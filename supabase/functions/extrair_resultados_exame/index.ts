import { createClient } from "npm:@supabase/supabase-js@2";

const GEMINI_API_KEY = Deno.env.get("GEMINI_API_KEY")!;
const GEMINI_API_KEY_2 = Deno.env.get("GEMINI_API_KEY_2") ?? "";
// Exames usam a chave 2 como principal (cota separada do resumo do paciente,
// que usa a GEMINI_API_KEY); a chave 1 vira reserva aqui. Sem a chave 2, tudo usa a 1.
const CHAVE_EXAMES = GEMINI_API_KEY_2 || GEMINI_API_KEY;
const CHAVE_RESERVA = GEMINI_API_KEY_2 ? GEMINI_API_KEY : "";
const ANTHROPIC_API_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const BUCKET = "documentos-paciente";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// Segurança: esta função NÃO usa service_role e NÃO escreve no banco. Ela só
// lê o arquivo do exame com o JWT do próprio médico logado (a RLS/Storage
// policy decide o que ele pode ler) e devolve os resultados extraídos pra
// ele revisar na tela. Só depois da revisão o frontend grava nos gráficos.
// verify_jwt sozinho NÃO basta: a anon key (pública, está no bundle do site)
// também é um JWT válido — por isso a checagem de usuário real logo abaixo.

const MAX_BYTES = 15 * 1024 * 1024; // inline_data do Gemini: ~20MB por requisição
const MAX_RESULTADOS = 200;

const SYSTEM_INSTRUCTION = `Você extrai resultados numéricos de exames laboratoriais a partir do documento enviado (PDF ou imagem de laudo), para um médico tricologista acompanhar a evolução do paciente.

Regras:
- Extraia APENAS resultados numéricos (valor medido) claramente legíveis. Ignore resultados qualitativos (ex: "Não reagente", "Ausente", "Positivo") e qualquer valor ilegível ou duvidoso. Nunca invente, estime ou deduza valores.
- "nome": nome do analito em português, curto e padronizado, SEM a unidade e SEM parênteses (ex: "Ferritina", "Vitamina D 25-OH", "TSH", "Zinco", "Hemoglobina"). Use sempre o mesmo nome para o mesmo analito.
- "unidade": exatamente como impressa no laudo (ex: "ng/mL", "mg/dL", "µUI/mL"). Se não houver unidade impressa, use null.
- "valor": número (use ponto como separador decimal; converta "1.234,5" para 1234.5). Se o resultado vier com sinal de menor/maior (ex: "< 0,5"), coloque 0.5 em "valor" e o sinal em "comparador" ("<" ou ">"); caso contrário "comparador" é null.
- "data": data da COLETA do material no formato AAAA-MM-DD. Se o laudo só trouxer data de emissão/liberação, use essa. Se a data estiver ausente, use null.
- Se o laudo mostrar colunas de resultados ANTERIORES com suas datas (histórico), inclua cada resultado anterior como uma entrada própria com a data correspondente — somente quando a data estiver claramente indicada.
- "referencia": valor de referência como impresso (ex: "15 a 150"), ou null.
- "paciente_no_documento": nome do paciente exatamente como impresso no documento, ou null se não aparecer.
- Se o documento não contiver nenhum resultado numérico de exame, devolva "resultados" como lista vazia.`;

const RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    paciente_no_documento: { type: "STRING", nullable: true },
    resultados: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          nome: { type: "STRING" },
          unidade: { type: "STRING", nullable: true },
          valor: { type: "NUMBER" },
          comparador: { type: "STRING", nullable: true },
          data: { type: "STRING", nullable: true },
          referencia: { type: "STRING", nullable: true },
        },
        required: ["nome", "valor"],
      },
    },
  },
  required: ["resultados"],
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function textoOuNull(v: unknown, max = 120): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim().slice(0, max);
  return t === "" ? null : t;
}

function dataValida(v: unknown): string | null {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(v + "T00:00:00Z");
  if (Number.isNaN(d.getTime())) return null;
  const ano = d.getUTCFullYear();
  // descarta datas absurdas (erro de leitura) e datas no futuro
  if (ano < 1990 || d.getTime() > Date.now() + 86400000) return null;
  return v;
}

const MODELO_PRINCIPAL = "gemini-3.6-flash";

async function chamarGeminiUmaVez(mimeType: string, base64: string, modelo = MODELO_PRINCIPAL, timeoutMs = 60000, chave = CHAVE_EXAMES) {
  const resp = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`,
    {
      method: "POST",
      headers: { "x-goog-api-key": chave, "Content-Type": "application/json" },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
        contents: [{
          role: "user",
          parts: [
            { inline_data: { mime_type: mimeType, data: base64 } },
            { text: "Extraia os resultados numéricos deste exame conforme as regras." },
          ],
        }],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: RESPONSE_SCHEMA,
          temperature: 0,
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    },
  );

  if (resp.status === 429) throw new Error("Limite de requisições do Gemini atingido (429) — tente novamente em alguns minutos.");
  if (resp.status === 503) throw new Error("Gemini temporariamente indisponível (503) — tente novamente.");
  if (!resp.ok) throw new Error(`Erro na chamada ao Gemini: ${resp.status} ${(await resp.text()).slice(0, 400)}`);

  const data = await resp.json();
  const parts: unknown = data?.candidates?.[0]?.content?.parts;
  const texto = Array.isArray(parts)
    ? parts.map((p) => (p && typeof (p as Record<string, unknown>).text === "string" ? (p as Record<string, unknown>).text as string : "")).join("").trim()
    : "";
  if (!texto) throw new Error("O Gemini não retornou resultado para este documento.");
  try {
    return JSON.parse(texto);
  } catch {
    throw new Error("Não foi possível interpretar a resposta da IA. Tente novamente.");
  }
}

// Outros modelos "flash" disponíveis para a mesma chave (gratuito, sem segredo novo).
async function modelosReserva(principal: string): Promise<string[]> {
  try {
    const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", {
      headers: { "x-goog-api-key": CHAVE_EXAMES },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return [];
    const d = await r.json();
    return (d.models ?? [])
      // deno-lint-ignore no-explicit-any
      .filter((m: any) => (m.supportedGenerationMethods ?? []).includes("generateContent"))
      // deno-lint-ignore no-explicit-any
      .map((m: any) => String(m.name).replace(/^models\//, ""))
      .filter((n: string) => /flash/.test(n) && !/image|tts|live|audio|embed|robotics|computer|native/.test(n) && n !== principal)
      .sort()
      .reverse()
      .slice(0, 2);
  } catch {
    return [];
  }
}

async function chamarGemini(mimeType: string, base64: string) {
  try {
    return await chamarGeminiUmaVez(mimeType, base64, MODELO_PRINCIPAL, 55000);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "";
    // só recorre a reserva em sobrecarga/limite/timeout/chave recusada; e não se o Claude é o reserva
    if (ANTHROPIC_API_KEY || !/503|429|timed out|timeout|API key|ao Gemini: (400|401|403)/i.test(msg)) throw e;
    let ultimo: unknown = e;
    if (CHAVE_RESERVA) {
      try {
        console.error(`Gemini principal falhou (${msg}); tentando a chave reserva`);
        return await chamarGeminiUmaVez(mimeType, base64, MODELO_PRINCIPAL, 35000, CHAVE_RESERVA);
      } catch (e3) {
        ultimo = e3;
      }
    }
    for (const modelo of await modelosReserva(MODELO_PRINCIPAL)) {
      try {
        console.error(`Gemini principal falhou (${msg}); tentando ${modelo}`);
        return await chamarGeminiUmaVez(mimeType, base64, modelo, 22000);
      } catch (e2) {
        ultimo = e2;
      }
    }
    throw ultimo;
  }
}

// Reserva: Claude (só roda se o secret ANTHROPIC_API_KEY existir).
async function chamarClaude(mimeType: string, base64: string) {
  const bloco = mimeType === "application/pdf"
    ? { type: "document", source: { type: "base64", media_type: mimeType, data: base64 } }
    : { type: "image", source: { type: "base64", media_type: mimeType, data: base64 } };
  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: "claude-sonnet-5-5",
      max_tokens: 8000,
      system: SYSTEM_INSTRUCTION,
      tools: [{
        name: "registrar_resultados",
        description: "Registra os resultados numéricos extraídos do exame.",
        input_schema: {
          type: "object",
          properties: {
            paciente_no_documento: { type: ["string", "null"] },
            resultados: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  nome: { type: "string" },
                  unidade: { type: ["string", "null"] },
                  valor: { type: "number" },
                  comparador: { type: ["string", "null"] },
                  data: { type: ["string", "null"] },
                  referencia: { type: ["string", "null"] },
                },
                required: ["nome", "valor"],
              },
            },
          },
          required: ["resultados"],
        },
      }],
      tool_choice: { type: "tool", name: "registrar_resultados" },
      messages: [{ role: "user", content: [bloco, { type: "text", text: "Extraia os resultados numéricos deste exame conforme as regras." }] }],
    }),
    signal: AbortSignal.timeout(55000),
  });
  if (!resp.ok) throw new Error(`Erro na chamada ao Claude: ${resp.status} ${(await resp.text()).slice(0, 300)}`);
  const data = await resp.json();
  const uso = Array.isArray(data?.content) ? data.content.find((c: { type: string }) => c.type === "tool_use") : null;
  if (!uso?.input) throw new Error("O Claude não retornou resultado para este documento.");
  return uso.input;
}

async function lerComIA(mimeType: string, base64: string) {
  try {
    return await chamarGemini(mimeType, base64);
  } catch (erroGemini) {
    if (!ANTHROPIC_API_KEY) throw erroGemini;
    console.error("Gemini falhou, usando Claude:", erroGemini instanceof Error ? erroGemini.message : erroGemini);
    return await chamarClaude(mimeType, base64);
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });

  try {
    const authHeader = req.headers.get("Authorization") ?? "";
    const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: userData, error: userError } = await supabase.auth.getUser();
    if (userError || !userData?.user) {
      return json({ error: "Não autenticado." }, 401);
    }

    let exameId: unknown;
    try {
      ({ exame_id: exameId } = await req.json());
    } catch {
      return json({ error: "Corpo da requisição inválido." }, 400);
    }
    if (typeof exameId !== "string" || !/^[0-9a-f-]{36}$/i.test(exameId)) {
      return json({ error: "exame_id é obrigatório." }, 400);
    }

    const { data: exame, error: exameError } = await supabase
      .from("exames")
      .select("id, nome_exame, data_exame, documentos(storage_path, mime_type, nome_arquivo)")
      .eq("id", exameId)
      .is("deletado_em", null)
      .maybeSingle();
    if (exameError) throw new Error(`Falha ao buscar o exame: ${exameError.message}`);
    if (!exame || !exame.documentos) return json({ error: "Exame não encontrado." }, 404);

    // deno-lint-ignore no-explicit-any
    const doc: any = Array.isArray(exame.documentos) ? exame.documentos[0] : exame.documentos;
    const nomeArquivo: string = doc.nome_arquivo ?? "";
    let mime: string = (doc.mime_type ?? "").toLowerCase();
    if (!mime) {
      const ext = nomeArquivo.toLowerCase().split(".").pop();
      mime = ext === "pdf" ? "application/pdf" : ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : (ext === "jpg" || ext === "jpeg") ? "image/jpeg" : "";
    }
    const suportado = mime === "application/pdf" || ["image/png", "image/jpeg", "image/webp"].includes(mime);
    if (!suportado) {
      return json({ error: "Este arquivo não é um PDF nem uma imagem — não dá para ler os resultados." }, 422);
    }

    const { data: blob, error: downloadError } = await supabase.storage.from(BUCKET).download(doc.storage_path);
    if (downloadError || !blob) throw new Error(`Falha ao baixar o arquivo do exame: ${downloadError?.message ?? "sem dados"}`);
    if (blob.size > MAX_BYTES) {
      return json({ error: "O arquivo é grande demais para a leitura por IA (limite de 15 MB)." }, 413);
    }

    const bytes = new Uint8Array(await blob.arrayBuffer());
    const bruto = await lerComIA(mime, toBase64(bytes));

    const resultados: Array<Record<string, unknown>> = [];
    for (const r of Array.isArray(bruto?.resultados) ? bruto.resultados : []) {
      const nome = textoOuNull(r?.nome, 80);
      const valor = typeof r?.valor === "number" ? r.valor : Number(r?.valor);
      if (!nome || !Number.isFinite(valor)) continue;
      const comparador = r?.comparador === "<" || r?.comparador === ">" ? r.comparador : null;
      resultados.push({
        nome,
        unidade: textoOuNull(r?.unidade, 30),
        valor,
        comparador,
        data: dataValida(r?.data),
        referencia: textoOuNull(r?.referencia, 60),
      });
      if (resultados.length >= MAX_RESULTADOS) break;
    }

    return json({
      ok: true,
      paciente_no_documento: textoOuNull(bruto?.paciente_no_documento, 150),
      exame: { nome: exame.nome_exame, data: exame.data_exame },
      resultados,
    });
  } catch (err) {
    const mensagem = err instanceof Error ? err.message : String(err);
    console.error("extrair_resultados_exame falhou:", mensagem);
    return json({ error: mensagem }, 500);
  }
});
