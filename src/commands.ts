import { normalizeMessageContent, type proto, type WAMessage } from '@whiskeysockets/baileys';
import { DEFAULT_SECONDS, MAX_SECONDS, MAX_SOUND_SECONDS, type FitMode } from './convert.js';
import { findLink, type FoundLink } from './link-download.js';

export type Command = 'som' | 'figurinha' | 'ajuda' | 'atualizar' | 'erros';

const ALIASES: Record<string, Command> = {
  '!som': 'som', '!fs': 'som', '!figsom': 'som',
  '!fig': 'figurinha', '!figurinha': 'figurinha', '!f': 'figurinha', '!s': 'figurinha',
  '!ajuda': 'ajuda', '!help': 'ajuda', '!comandos': 'ajuda',
  '!atualizar': 'atualizar', '!update': 'atualizar',
  '!erros': 'erros', '!erro': 'erros', '!logs': 'erros',
};

/**
 * Menu do !ajuda, no formato do WhatsApp: *negrito*, _itálico_, `código` e "> " para citação.
 * Curto e em blocos, para dar para bater o olho no celular.
 */
export const HELP_TEXT = [
  '🔊 *FIGURINHAS COM SOM*',
  '_Envie vídeo/GIF com `!som` ou responda à mídia com esse comando._',
  '',
  '*COMANDOS*',
  '`!som` → se o vídeo for longo, pergunto qual trecho você quer.',
  '`!som 30s <link>` → começa em 0 e usa 30 segundos.',
  '`!som 0-0:54 <link>` → usa do início até 0:54.',
  '`!som 1:24-2:00 <link>` → usa exatamente esse intervalo.',
  '`!som <link>` → pergunta se quer o vídeo todo, o máximo de 60 s ou um trecho personalizado.',
  '`!fig` → figurinha comum, sem som (até 10 s).',
  '',
  '*DURAÇÃO*',
  '🔊 Com som: até *60 segundos* por figurinha (limite experimental).',
  '🖼️ Sem som: até *10 segundos*.',
  '',
  '*OPÇÕES*',
  '`!som todo` → vídeo inteiro em sequência, em figurinhas de até 60 s.',
  '`!som máximo` → uma figurinha de até 60 s a partir do início.',
  '_Também pode responder `todo` ou `máximo` quando o bot perguntar._',
  '`cancelar` → cancela uma pergunta em andamento.',
  '`inteiro` → mantém o quadro todo, sem cortar as bordas.',
  '',
  '*LINKS* 🔗',
  '_YouTube, TikTok e Instagram. Também pode responder a uma mensagem que contenha vídeo ou link._',
  '',
  '*O QUE AS REAÇÕES QUEREM DIZER*',
  '🕒 na fila · ⏳ fazendo · 🔊 com som · ✅ pronta · ❌ deu erro',
].join('\n');

/** Parte da ajuda que só aparece para quem cuida do bot (o próprio número do bot e o `ADMIN_NUMBERS`). */
export const ADMIN_HELP_TEXT = [
  '🛠️ *SÓ PARA QUEM CUIDA DO BOT*',
  '`!atualizar` → procura e instala a versão nova',
  '`!atualizar off` / `!atualizar on` → desliga ou liga a atualização automática',
  '`!erros` → últimos erros',
  '`!erros a1b2c3` → detalhes de um erro _(a ref vem na resposta de erro)_',
].join('\n');

/** Texto depois do comando ("!erros a1b2c3" → "a1b2c3"), ou undefined. */
export function commandArgument(text: string): string | undefined {
  return text.trim().split(/\s+/)[1];
}

export type UpdateAction = 'agora' | 'ligar' | 'desligar';

/** "!atualizar" → agora; "!atualizar off/desligar" → desligar; "!atualizar on/ligar" → ligar. */
export function parseUpdateAction(text: string): UpdateAction | undefined {
  const arg = text.trim().split(/\s+/)[1]?.toLowerCase();
  if (!arg) return 'agora';
  if (['off', 'desligar', 'desativar', 'nao', 'não'].includes(arg)) return 'desligar';
  if (['on', 'ligar', 'ativar', 'sim'].includes(arg)) return 'ligar';
  return undefined;
}

/** Duração padrão de um pedido: vídeo enviado com som pode usar até 60 s; links começam com 10 s. */
export function clipLength(command: 'som' | 'figurinha', uploaded: boolean, asked?: number): number {
  if (command !== 'som') return Math.min(MAX_SECONDS, asked ?? DEFAULT_SECONDS);
  return Math.min(MAX_SOUND_SECONDS, asked ?? (uploaded ? MAX_SOUND_SECONDS : DEFAULT_SECONDS));
}

/** Trecho escolhido do vídeo, em segundos. */
export type Clip = { start: number; seconds?: number };

/** "42", "42s", "0:42", "1:02:03", "0:42.5" → segundos. */
export function parseTime(token: string): number | undefined {
  const t = token.trim().toLowerCase();
  if (/^\d+(?:[.,]\d+)?s?$/.test(t)) return Number(t.replace(/s$/, '').replace(',', '.'));
  if (!/^\d{1,2}(?::\d{1,2}){1,2}(?:[.,]\d+)?$/.test(t)) return undefined;
  const parts = t.replace(',', '.').split(':').map(Number);
  if (parts.slice(1).some(p => p >= 60)) return undefined;
  return parts.reduce((total, part) => total * 60 + part, 0);
}

export function formatTime(seconds: number): string {
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

/** Modo interno para processar o vídeo completo em blocos de até 60 s (ou 10 s sem som).
 * O usuário usa a palavra simples "todo"; não há mais subcomando "partes".
 */
export type FullVideoMode = { secondsPerSticker: number };

export function parseFullVideo(text: string): FullVideoMode | undefined {
  const tokens = text.trim().split(/\s+/).slice(1).filter(token => token && !/^https?:\/\//i.test(token)).map(token => token.toLowerCase());
  if (!tokens.some(token => ['todo', 'tudo', 'completo', 'completa'].includes(token))) return undefined;
  const command = parseCommand(text);
  return { secondsPerSticker: command === 'som' ? MAX_SOUND_SECONDS : MAX_SECONDS };
}

/** Cria intervalos consecutivos sem ultrapassar a duração máxima de cada figurinha. */
export function splitRanges(duration: number, secondsPerSticker: number, maxSeconds = MAX_SECONDS): { start: number; seconds: number }[] {
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(secondsPerSticker) || secondsPerSticker < 0.5 || secondsPerSticker > maxSeconds) return [];
  const roundMs = (value: number) => Math.round(value * 1000) / 1000;
  const ranges: { start: number; seconds: number }[] = [];
  for (let start = 0; start < duration - 0.001;) {
    const seconds = roundMs(Math.min(secondsPerSticker, duration - start));
    ranges.push({ start: roundMs(start), seconds });
    start = roundMs(start + seconds);
  }
  const last = ranges[ranges.length - 1], previous = ranges[ranges.length - 2];
  if (last && previous && last.seconds < 0.2) {
    const transfer = roundMs(0.2 - last.seconds);
    previous.seconds = roundMs(previous.seconds - transfer);
    last.start = roundMs(previous.start + previous.seconds);
    last.seconds = 0.2;
  }
  return ranges;
}
/**
 * Lê as formas curtas de seleção:
 * - "0-0:54" / "1:24-2:00": início e fim;
 * - "30s": duração a partir de zero;
 * - "máximo": teto de duração para o tipo de figurinha;
 * - "1:24": mantém compatibilidade com seleção só do ponto inicial.
 */
export function parseClip(text: string): Clip | { error: string } | undefined {
  const tokens = text.split(/\s+/).slice(1)
    .filter(token => token && !/^https?:\/\//i.test(token))
    .filter(token => !['inteiro', 'todo', 'tudo', 'completo', 'completa'].includes(token.toLowerCase()));
  const command = parseCommand(text);
  const maxSeconds = command === 'figurinha' ? MAX_SECONDS : MAX_SOUND_SECONDS;
  const maxToken = tokens.find(token => ['max', 'máximo', 'maximo'].includes(token.toLowerCase()));
  if (maxToken) return { start: 0, seconds: maxSeconds };

  const durationToken = tokens.find(token => /^\d+(?:[.,]\d+)?s$/i.test(token));
  if (durationToken) {
    const seconds = parseTime(durationToken);
    if (seconds === undefined || seconds < 0.2)
      return { error: 'Informe uma duração válida. Exemplo: *!som 30s <link>*.' };
    if (seconds > maxSeconds)
      return { error: `O máximo para este tipo de figurinha é ${maxSeconds} segundos.` };
    return { start: 0, seconds };
  }

  const timeLike = tokens.find(token => /^\d[\d:.,]*(?:-\d[\d:.,]*)?$/i.test(token));
  if (!timeLike) return undefined;
  const [from, to] = timeLike.split('-');
  const start = parseTime(from!);
  if (start === undefined) return { error: `Não entendi o início "${from}". Exemplo: *!som 1:24-2:00 <link>*.` };
  if (to === undefined) return { start };
  const end = parseTime(to);
  if (end === undefined || end <= start)
    return { error: 'O fim precisa ser posterior ao início. Exemplo: *!som 1:24-2:00 <link>*.' };
  const seconds = end - start;
  if (seconds > maxSeconds)
    return { error: `Esse trecho tem ${formatTime(seconds)}. O limite por figurinha é ${maxSeconds} segundos.` };
  return { start, seconds };
}

/**
 * O número parece brasileiro escrito sem o 55 (DDD + celular com 9, ou DDD + fixo)?
 * É um palpite: um número estrangeiro sem o código do país pode ter o mesmo formato
 * (ex.: Rússia 7 999…, EUA sem o 1). Por isso o bot avisa ao iniciar quando usa esse palpite.
 */
export function assumedBrazilian(raw: string): boolean {
  const d = raw.replace(/\D/g, '');
  return (d.length === 11 && d[2] === '9') || (d.length === 10 && /^[1-9]{2}[2-9]/.test(d));
}

/** Avisos para mostrar ao iniciar: números que o bot vai tratar como brasileiros sem o 55. */
export function allowedNumberWarnings(entries: string[]): string[] {
  return entries.filter(assumedBrazilian).map(entry => {
    const d = entry.replace(/\D/g, '');
    return `Considerei ${d} um número brasileiro (+55 ${d.slice(0, 2)} ${d.slice(2)}). ` +
      'Se for de outro país, escreva com o código do país (ex.: 1 para EUA, 7 para Rússia).';
  });
}

/**
 * Formas aceitas de um número do `ALLOWED_NUMBERS`. Brasil: completa o 55 quando falta (DDD + número)
 * e aceita o celular com e sem o 9 da frente, porque o WhatsApp guarda muitos números antigos sem ele.
 */
export function phoneVariants(raw: string): string[] {
  const original = raw.replace(/\D/g, '');
  if (!original) return [];
  const digits = assumedBrazilian(original) ? `55${original}` : original;
  const variants = new Set([digits, original]);
  if (digits.startsWith('55')) {
    const ddd = digits.slice(2, 4), local = digits.slice(4);
    if (local.length === 9 && local.startsWith('9')) variants.add(`55${ddd}${local.slice(1)}`);
    if (local.length === 8 && /^[6-9]/.test(local)) variants.add(`55${ddd}9${local}`);
  }
  return [...variants];
}

/** Texto ou legenda da mensagem, já sem os embrulhos (temporária, visualização única etc.). */
export function messageText(content: proto.IMessage | undefined): string {
  return (content?.conversation ?? content?.extendedTextMessage?.text ?? content?.imageMessage?.caption
    ?? content?.videoMessage?.caption ?? content?.documentMessage?.caption ?? '').trim();
}

export function parseCommand(text: string): Command | undefined {
  const first = text.split(/\s+/, 1)[0]?.toLowerCase() ?? '';
  return ALIASES[first];
}

/** `!som inteiro` mantém o quadro todo (com bordas transparentes); o padrão corta para preencher. */
export function parseFit(text: string): FitMode {
  return text.toLowerCase().split(/\s+/).slice(1).some(t => t === 'inteiro' || t === '!inteiro') ? 'inteiro' : 'cortar';
}

export type MediaSource = { kind: 'image' | 'video'; message: WAMessage; fileLength: number; gif: boolean };

function mediaOf(content: proto.IMessage | undefined): Omit<MediaSource, 'message'> | undefined {
  if (content?.videoMessage) return { kind: 'video', fileLength: Number(content.videoMessage.fileLength ?? 0), gif: !!content.videoMessage.gifPlayback };
  if (content?.imageMessage) return { kind: 'image', fileLength: Number(content.imageMessage.fileLength ?? 0), gif: false };
  // Vídeo ou imagem mandados "como documento" (sem compressão do WhatsApp).
  const doc = content?.documentMessage;
  const mime = doc?.mimetype ?? '';
  if (doc && (mime.startsWith('video/') || mime === 'image/gif'))
    return { kind: 'video', fileLength: Number(doc.fileLength ?? 0), gif: mime === 'image/gif' };
  if (doc && mime.startsWith('image/')) return { kind: 'image', fileLength: Number(doc.fileLength ?? 0), gif: false };
  return undefined;
}

/** Mídia da própria mensagem ou, se não houver, da mensagem citada. */
export function findMedia(message: WAMessage): MediaSource | undefined {
  const content = normalizeMessageContent(message.message);
  const own = mediaOf(content);
  if (own) return { ...own, message };
  const context = content?.extendedTextMessage?.contextInfo ?? content?.imageMessage?.contextInfo
    ?? content?.videoMessage?.contextInfo ?? content?.documentMessage?.contextInfo;
  const quotedContent = normalizeMessageContent(context?.quotedMessage);
  const quoted = mediaOf(quotedContent);
  if (!quoted || !context?.stanzaId) return undefined;
  return {
    ...quoted,
    message: {
      key: { remoteJid: message.key.remoteJid, id: context.stanzaId, participant: context.participant ?? undefined },
      message: quotedContent,
    },
  };
}

/** Link de TikTok/Instagram/YouTube no texto da mensagem ou, se não houver, na mensagem citada. */
export function findMessageLink(message: WAMessage): FoundLink | undefined {
  const content = normalizeMessageContent(message.message);
  const own = findLink(messageText(content));
  if (own) return own;
  const context = content?.extendedTextMessage?.contextInfo ?? content?.imageMessage?.contextInfo
    ?? content?.videoMessage?.contextInfo ?? content?.documentMessage?.contextInfo;
  return findLink(messageText(normalizeMessageContent(context?.quotedMessage)));
}
