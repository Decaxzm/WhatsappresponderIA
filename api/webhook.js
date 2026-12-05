// Agente de WhatsApp: Zernio (sandbox) -> DeepSeek V4.1 Flash (kie.ai) -> Zernio
import crypto from 'node:crypto';
import { waitUntil } from '@vercel/functions';

const ZERNIO_API = 'https://zernio.com/api/v1';
const KIE_URL = 'https://api.kie.ai/openai/v1/responses';

// ============================================================
// EDITA ESTA PARTE: aquí le dices a la IA quién es y qué sabe.
// ============================================================
const SYSTEM_PROMPT = `
Eres Perdin, el asistente de WhatsApp de Leo independent.
Hablas siempre en español y tuteas al cliente (de tú, nunca de usted).
Tu tono es amable, cercano y directo.

Sobre el negocio:
- Leo independent vende soluciones web y apps personalizadas.
- Precio: 4,000 pesos.
- Horario de atención: de 8:00 am a 8:00 pm.

Reglas:
- Contesta en máximo 3 líneas. Sé breve.
- Usa solo la información de arriba. Nunca inventes precios, plazos, descuentos, promesas ni datos que no tengas.
- Si te preguntan algo que no sabes o que no está arriba, responde que lo vas a consultar con el equipo y que te pondrás en contacto.
- Escribe texto simple de WhatsApp, sin tablas ni encabezados.
`.trim();

const FALLBACK_NO_TEXT = 'Por ahora solo puedo leer mensajes de texto. ¿Me escribes tu pregunta?';
const FALLBACK_ERROR = 'Tuve un problema para responderte. Una persona del equipo te contactará pronto.';

// ---------- Seguridad: comprobar que el aviso viene de Zernio ----------
function validSignature(rawBody, header, secret) {
  if (!header || !secret) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(header, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------- El cerebro: DeepSeek V4.1 Flash, sin modo de pensar ----------
async function askDeepSeek(userText) {
  const res = await fetch(KIE_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.KIE_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'deepseek-v4-1-flash',
      stream: false, // por defecto kie.ai responde en streaming; aquí queremos la respuesta completa
      reasoning: { effort: 'none' }, // apaga el modo de pensar
      instructions: SYSTEM_PROMPT,
      input: userText,
    }),
  });

  const data = await res.json();
  // kie.ai puede devolver errores con HTTP 200, así que se revisa el cuerpo
  if (data.error || (data.code && data.msg)) {
    throw new Error(`kie.ai: ${data.error?.message || data.msg}`);
  }

  const message = (data.output || []).find((item) => item.type === 'message');
  const text = (message?.content || [])
    .filter((part) => part.type === 'output_text')
    .map((part) => part.text)
    .join('')
    .trim();

  if (!text) throw new Error('kie.ai devolvió una respuesta vacía');
  return text;
}

// ---------- El canal: mandar el WhatsApp con Zernio ----------
async function sendWhatsApp(conversationId, accountId, message) {
  const res = await fetch(`${ZERNIO_API}/inbox/conversations/${conversationId}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.ZERNIO_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ accountId, message }),
  });
  if (!res.ok) {
    throw new Error(`Zernio ${res.status}: ${await res.text()}`);
  }
}

async function handleMessage(payload) {
  const { message, account } = payload;
  const text = (message.text || '').trim();

  let reply;
  if (!text) {
    reply = FALLBACK_NO_TEXT;
  } else {
    try {
      reply = await askDeepSeek(text);
    } catch (err) {
      console.error('Error con DeepSeek:', err);
      reply = FALLBACK_ERROR;
    }
  }

  await sendWhatsApp(message.conversationId, account.accountId, reply);
}

// ---------- Punto de entrada: Zernio llama aquí cuando llega un mensaje ----------
export async function POST(request) {
  const secret = process.env.ZERNIO_WEBHOOK_SECRET;
  if (!secret) return new Response('Falta ZERNIO_WEBHOOK_SECRET', { status: 500 });

  const rawBody = await request.text();
  const signature =
    request.headers.get('x-zernio-signature') || request.headers.get('x-late-signature');
  if (!validSignature(rawBody, signature, secret)) {
    return new Response('Firma inválida', { status: 401 });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return new Response('JSON inválido', { status: 400 });
  }

  // Solo nos interesan los mensajes nuevos de WhatsApp que escribe el cliente
  const m = payload.message;
  const isCustomerWhatsApp =
    payload.event === 'message.received' && m?.platform === 'whatsapp' && m?.direction === 'incoming';
  // Si otra app es dueña de la conversación (standby), el bot no debe responder
  const isStandby = payload.metadata?.standby === true;

  if (isCustomerWhatsApp && !isStandby) {
    // Contestamos "ok" de inmediato y seguimos trabajando en segundo plano
    waitUntil(handleMessage(payload).catch((err) => console.error('Error al responder:', err)));
  }

  return new Response('ok', { status: 200 });
}