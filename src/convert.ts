import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ConversionError, ffmpeg, mapLimit, PARALLEL, probe, ToolError, withTempDir } from './ffmpeg.js';
import { addStickerMetadata, inspectWebp, type StickerMetadata } from './webp.js';

/** Limites da figurinha comum seguem o formato tradicional; o envelope sonoro tem limites próprios. */
export const STICKER_SIZE = 512;
export const MAX_STATIC_BYTES = 100_000;
export const MAX_ANIMATED_BYTES = 500_000;
export const MAX_SECONDS = 10;
/** Limites experimentais do formato sonoro: 60 s e 1,36 MB já foram reproduzidos em Android. */
export const MAX_SOUND_SECONDS = 60;
export const MAX_SOUND_BYTES = 1_300_000; // margem abaixo dos 1,36 MB observados
export const DEFAULT_SECONDS = 10;
export const MAX_INPUT_BYTES = 16 * 1024 * 1024;
export const MAX_BATCH_INPUT_BYTES = 64 * 1024 * 1024;
/** Opus a 64 kbit/s: margem de 12 KB/s para até 60 s. */
export const MAX_AUDIO_BYTES = Math.max(256_000, MAX_SOUND_SECONDS * 12_000);
/** Resolução máxima aceita (vídeo até 4K; foto até 100 megapixels): acima disso só gasta CPU e memória. */
export const MAX_VIDEO_PIXELS = 4096 * 2304;
export const MAX_IMAGE_PIXELS = 100_000_000;

/** Espaço guardado para o bloco EXIF com nome do pacote. */
const METADATA_RESERVE = 2_000;
/** Volume máximo abaixo disso (dBFS) conta como "sem som audível". */
const SILENCE_DB = -50;

/**
 * Como o vídeo ocupa o quadrado 512×512:
 * - `cortar` (padrão): preenche o quadrado inteiro cortando o excesso no centro, sem bordas.
 * - `inteiro`: mostra o quadro todo, com bordas transparentes onde sobrar espaço.
 */
export type FitMode = 'cortar' | 'inteiro';

export type StickerOptions = {
  fit?: FitMode;
  meta?: StickerMetadata;
  /** Também extrai o áudio (em paralelo com a imagem). */
  withAudio?: boolean;
  /** Começa neste segundo do vídeo (padrão 0). */
  startSeconds?: number;
  /** Duração desejada: até 60 s com áudio ou até 10 s sem áudio. */
  maxSeconds?: number;
  /** Limite de entrada alternativo, usado pelo modo de divisão em lote. */
  maxInputBytes?: number;
  /** Recebe o tempo de cada etapa, para medir desempenho. */
  onStep?: (step: string, ms: number) => void;
  /** Chamado assim que o áudio alinhado à duração final do WebP fica pronto, para iniciar o upload. */
  onAudio?: (audio: Buffer) => void;
};

export type StickerResult = {
  sticker: Buffer;
  animated: boolean;
  durationMs: number;
  /** O vídeo de origem era mais longo que o trecho efetivamente convertido. */
  trimmed: boolean;
  /** Trecho usado, em segundos do vídeo de origem. */
  startSeconds?: number;
  clipSeconds?: number;
  /** O arquivo de origem tem uma faixa de áudio. */
  hasAudio: boolean;
  /** Excede os limites da figurinha tradicional e só pode ser enviado no formato com som. */
  soundOnly?: boolean;
  /** Áudio Ogg/Opus pronto, quando `withAudio` foi pedido e deu certo. */
  audio?: Buffer;
  /** A faixa de áudio existe, mas está em silêncio. */
  audioSilent?: boolean;
  /** Por que o áudio não pôde ser preparado (a figurinha em si saiu). */
  audioError?: Error;
};

/**
 * Degraus de qualidade, do melhor para o mais leve: [quadros/s, qualidade WebP, resolução de trabalho].
 * Abaixo de 512 o conteúdo é reduzido e ampliado de volta: o arquivo fica menor e a figurinha
 * continua do mesmo tamanho na tela.
 */
const LADDER: readonly (readonly [number, number, number])[] = [
  // A prioridade é manter movimento fluido; reduzimos detalhe/qualidade antes de derrubar o FPS.
  [30, 58, 512], [24, 52, 512], [20, 46, 448], [18, 40, 384], [15, 34, 320], [12, 28, 256], [12, 20, 192],
  // Reserva de emergência: só usada se os degraus de qualidade normal não couberem no limite.
  [12, 16, 160], [12, 12, 128], [10, 10, 128], [8, 8, 96], [6, 6, 96],
];

function withMetadata(webp: Buffer, meta?: StickerMetadata): Buffer {
  return meta?.packName || meta?.publisher ? addStickerMetadata(webp, meta) : webp;
}

/**
 * Pulo até o início do trecho. Antes do -i, o FFmpeg pula direto para perto do ponto e decodifica
 * só a partir dali: rápido e preciso no quadro (porque o vídeo é recodificado depois).
 */
function seekArgs(start: number): string[] {
  return start > 0 ? ['-ss', start.toFixed(3)] : [];
}

function formatSeconds(seconds: number): string {
  const s = Math.floor(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Recusa logo, antes de decodificar, imagens e vídeos com resolução absurda (8K, fotos de 200 MP, arquivos forjados). */
function checkResolution(info: { width?: number; height?: number }, maxPixels: number, kind: 'vídeo' | 'imagem'): void {
  const { width = 0, height = 0 } = info;
  if (width * height > maxPixels || Math.max(width, height) > 16384)
    throw new ConversionError(`Esse ${kind} tem resolução alta demais (${width}×${height}). ` +
      (kind === 'vídeo' ? 'Mande em 4K ou menos.' : 'Mande uma foto menor.'), 'RESOLUCAO');
}

function checkInput(input: Buffer, maxBytes = MAX_INPUT_BYTES): void {
  if (!input.length) throw new ConversionError('O arquivo veio vazio.', 'ARQUIVO-VAZIO');
  if (input.length > maxBytes) throw new ConversionError(
    'O arquivo passa de ' + Math.round(maxBytes / 1024 / 1024) + ' MB.', 'TAMANHO');
}

/** Lê a duração total do vídeo para dividir o arquivo inteiro em partes. */
export async function getVideoDuration(input: Buffer, maxInputBytes = MAX_INPUT_BYTES): Promise<number> {
  checkInput(input, maxInputBytes);
  return withTempDir(async dir => {
    const source = join(dir, 'entrada');
    await writeFile(source, input);
    const info = await probe(source);
    if (!info.hasVideo) throw new ConversionError('Não encontrei vídeo nesse arquivo.', 'SEM-VIDEO');
    checkResolution(info, MAX_VIDEO_PIXELS, 'vídeo');
    if (!info.durationSec) throw new ConversionError('Não consegui identificar a duração total do vídeo.', 'DURACAO');
    return info.durationSec;
  });
}

/** Primeira etapa: só ajusta o enquadramento (o resto fica para os degraus). */
function framingFilter(fit: FitMode, fps?: number): string {
  const S = STICKER_SIZE;
  const steps = ['setpts=PTS-STARTPTS', fps ? `fps=${fps}` : ''];
  if (fit === 'cortar') steps.push(`scale=${S}:${S}:force_original_aspect_ratio=increase:flags=lanczos`, `crop=${S}:${S}`);
  else steps.push(`scale=${S}:${S}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos`);
  steps.push('setsar=1');
  return steps.filter(Boolean).join(',');
}

/** Filtro de um degrau, aplicado sobre o intermediário já enquadrado (largura w × altura h). */
function stepFilter(fit: FitMode, [fps, , detail]: readonly [number, number, number], w: number, h: number, prefix = ''): string {
  const S = STICKER_SIZE;
  const steps = [prefix, `fps=${fps}`];
  if (detail < S) {
    const dw = Math.max(2, Math.round(w * detail / S / 2) * 2), dh = Math.max(2, Math.round(h * detail / S / 2) * 2);
    steps.push(`scale=${dw}:${dh}:flags=area`, `scale=${w}:${h}:flags=bicubic`);
  }
  if (fit === 'inteiro') {
    // yuva420p em todos os quadros: as sobras ficam transparentes (e não pretas).
    steps.push('format=rgba', `pad=${S}:${S}:(ow-iw)/2:(oh-ih)/2:color=black@0`, 'format=yuva420p');
  } else steps.push('format=yuv420p');
  return steps.filter(Boolean).join(',');
}

async function encodeWebp(source: string, output: string, filter: string, quality: number, timeoutMs = 120_000): Promise<number> {
  await ffmpeg(['-loglevel', 'error', '-i', source, '-an', '-vf', filter,
    '-c:v', 'libwebp_anim', '-lossless', '0', '-quality', String(quality), '-compression_level', '6',
    '-loop', '0', '-f', 'webp', output], timeoutMs);
  return (await stat(output)).size;
}

/**
 * Extrai o áudio do trecho usado: Ogg/Opus mono 48 kHz (o formato das mensagens de voz, que
 * toca em todos os aparelhos), com um fade curto nas pontas para não estalar quando repete.
 */
async function extractAudio(source: string, start: number, seconds: number, output: string): Promise<{ audio: Buffer; silent: boolean }> {
  const fadeOut = Math.max(0, seconds - 0.12).toFixed(3);
  const { stderr } = await ffmpeg(['-loglevel', 'info', ...seekArgs(start), '-t', seconds.toFixed(3), '-i', source,
    '-map', '0:a:0', '-vn', '-sn', '-dn', '-ac', '1', '-ar', '48000',
    '-af', `asetpts=PTS-STARTPTS,afade=t=in:d=0.02,afade=t=out:st=${fadeOut}:d=0.12,volumedetect`,
    '-c:a', 'libopus', '-b:a', '64k', '-application', 'audio', '-map_metadata', '-1', '-f', 'ogg', output], 60_000);
  const audio = await readFile(output);
  if (!audio.length) throw new ConversionError('O áudio saiu vazio.', 'AUDIO');
  if (audio.length > MAX_AUDIO_BYTES) throw new ConversionError('O áudio ficou grande demais.', 'AUDIO');
  const raw = /max_volume:\s*(-?[\d.]+|-inf) dB/.exec(stderr)?.[1];
  const maxVolume = raw === '-inf' ? -Infinity : Number(raw);
  return { audio, silent: raw !== undefined && maxVolume <= SILENCE_DB };
}

/** Foto → figurinha estática (WebP 512×512, até 100 KB). */
export async function createStaticSticker(input: Buffer, fit: FitMode = 'cortar', meta?: StickerMetadata): Promise<StickerResult> {
  checkInput(input);
  return withTempDir(async dir => {
    const source = join(dir, 'entrada'), output = join(dir, 'figurinha.webp');
    await writeFile(source, input);
    const info = await probe(source);
    if (!info.hasVideo) throw new ConversionError('Não encontrei uma imagem nesse arquivo.', 'SEM-IMAGEM');
    checkResolution(info, MAX_IMAGE_PIXELS, 'imagem');
    const S = STICKER_SIZE;
    const filter = fit === 'cortar'
      ? `scale=${S}:${S}:force_original_aspect_ratio=increase:flags=lanczos,crop=${S}:${S},setsar=1`
      : `scale=${S}:${S}:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba,pad=${S}:${S}:(ow-iw)/2:(oh-ih)/2:color=black@0,setsar=1`;
    for (const quality of [80, 65, 50, 35, 20]) {
      await ffmpeg(['-loglevel', 'error', '-i', source, '-frames:v', '1', '-vf', filter,
        '-c:v', 'libwebp', '-quality', String(quality), '-compression_level', '6', '-f', 'webp', output], 30_000);
      const sticker = withMetadata(await readFile(output), meta);
      if (sticker.length <= MAX_STATIC_BYTES) {
        inspectWebp(sticker);
        return { sticker, animated: false, durationMs: 0, trimmed: false, hasAudio: false };
      }
    }
    throw new ConversionError('Não consegui deixar a figurinha abaixo de 100 KB.', 'LIMITE-100KB');
  });
}

/**
 * Vídeo/GIF → figurinha animada; até 10 s/500 KB sem som ou até 60 s/1,3 MB com som.
 *
 * Para ser rápido mesmo com vídeos pesados:
 * 1. decodifica o vídeo uma única vez para um intermediário 512 px (e, em paralelo, extrai o áudio);
 * 2. estima o tamanho final de cada degrau de qualidade com amostras curtas, codificadas em paralelo;
 * 3. codifica no melhor degrau estimado e tenta degraus progressivamente mais leves se exceder o limite,
 *    preservando FPS/qualidade sempre que possível e usando compressão WebP mais eficiente.
 */
export async function createAnimatedSticker(input: Buffer, options: StickerOptions = {}): Promise<StickerResult> {
  checkInput(input, options.maxInputBytes ?? MAX_INPUT_BYTES);
  const fit = options.fit ?? 'cortar';
  const timed = async <T>(step: string, work: () => Promise<T>): Promise<T> => {
    const t = performance.now();
    try { return await work(); } finally { options.onStep?.(step, performance.now() - t); }
  };
  return withTempDir(async dir => {
    const source = join(dir, 'entrada'), base = join(dir, 'base.mkv');
    await writeFile(source, input);
    const info = await timed('analisar', () => probe(source));
    if (!info.hasVideo) throw new ConversionError('Não encontrei vídeo nesse arquivo.', 'SEM-VIDEO');
    checkResolution(info, MAX_VIDEO_PIXELS, 'vídeo');
    const start = Math.max(0, options.startSeconds ?? 0);
    const total = info.durationSec;
    if (total !== undefined && start > 0 && start > total - 0.2)
      throw new ConversionError(`O vídeo tem só ${formatSeconds(total)}. Escolha um início antes disso.`, 'TRECHO');
    const sound = !!options.withAudio && info.hasAudio;
    const limit = (sound ? MAX_SOUND_BYTES : MAX_ANIMATED_BYTES) - METADATA_RESERVE;
    const wanted = Math.min(sound ? MAX_SOUND_SECONDS : MAX_SECONDS, options.maxSeconds ?? DEFAULT_SECONDS);
    const seconds = Math.min(wanted, (total ?? start + wanted) - start);
    if (seconds < 0.2) throw new ConversionError('O trecho é curto demais (mínimo 0,2 s).', 'TRECHO');

    // Preserva a taxa original até 30 FPS. Fontes de baixa taxa não são artificialmente aceleradas.
    const baseFps = Math.max(1, Math.min(30, Math.round(info.fps ?? 24)));
    const ladder = LADDER.filter(([fps]) => fps <= baseFps);
    const qualitySteps = [
      ...(ladder.length ? ladder : [[baseFps, 28, 256] as const, [baseFps, 20, 192] as const]),
      ...([
        [Math.min(baseFps, 12), 16, 160],
        [Math.min(baseFps, 12), 12, 128],
        [Math.min(baseFps, 10), 10, 128],
        [Math.min(baseFps, 8), 8, 96],
        [Math.min(baseFps, 6), 6, 96],
      ] as const),
    ].filter((step, index, all) =>
      all.findIndex(other => other[0] === step[0] && other[1] === step[1] && other[2] === step[2]) === index);

    // 1. Intermediário: enquadrado em 512, com timestamps zerados e FPS da origem (até 30).

    await timed('decodificar', () => ffmpeg(['-loglevel', 'error', ...seekArgs(start), '-t', seconds.toFixed(3), '-i', source,
      '-map', '0:v:0', '-an', '-sn', '-dn', '-vf', framingFilter(fit, baseFps),
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '10', '-pix_fmt', 'yuv444p', base], 120_000)
      .catch((error: unknown) => {
        throw error instanceof ToolError && !/não foi encontrado/.test(error.message)
          ? new ConversionError('Não consegui ler o vídeo. Ele pode estar corrompido ou num formato não suportado.', 'ARQUIVO-ILEGIVEL') : error;
      }));
    const baseInfo = await probe(base);
    const w = baseInfo.width ?? STICKER_SIZE, h = baseInfo.height ?? STICKER_SIZE;

    // 2. Estimativa: amostra de três janelas curtas (começo, meio, fim), ~1,5 s de vídeo.
    //    Busca binária pelo melhor degrau que deve caber: 2–3 amostras em vez de codificar tudo.
    let first = 0;
    if (seconds > 3) {
      const win = 0.5, mid = seconds / 2 - win / 2, end = seconds - win;
      // Entre aspas simples as vírgulas fazem parte da expressão, não separam filtros.
      const select = `select='between(t,0,${win})+between(t,${mid.toFixed(2)},${(mid + win).toFixed(2)})+between(t,${end.toFixed(2)},${seconds.toFixed(2)})',setpts=N/${baseFps}/TB`;
      const fitsEstimate = async (i: number) => {
        const size = await encodeWebp(base, join(dir, `amostra-${i}.webp`), stepFilter(fit, qualitySteps[i]!, w, h, select), qualitySteps[i]![1], 60_000);
        return size * seconds / (3 * win) <= limit * 0.85;
      };
      // Duas rodadas de duas amostras em paralelo (7 degraus):
      //   1ª: degraus 1 e 4. Se o 1 cabe, pronto (vídeos leves param aqui).
      //   2ª: degraus 2 e 3 (se o 4 cabe) ou 5 e 6 (se não); o 7 é o último recurso.
      first = await timed('estimar', async () => {
        let low = 0, high = qualitySteps.length - 1, best = high;
        while (low <= high) {
          const mid = Math.floor((low + high) / 2);
          if (await fitsEstimate(mid)) { best = mid; high = mid - 1; }
          else low = mid + 1;
        }
        return best;
      });
    }

    // 3. Codificação final no degrau escolhido; se a estimativa errou, desce um degrau.
    let sticker: Buffer | undefined;
    for (let i = first; i < qualitySteps.length && !sticker; i++) {
      const output = join(dir, `final-${i}.webp`), step = qualitySteps[i]!;
      const size = await timed(`codificar (degrau ${i + 1})`, () => encodeWebp(base, output, stepFilter(fit, step, w, h), step[1]));
      if (size <= limit) sticker = withMetadata(await readFile(output), options.meta);
    }
    if (!sticker) throw sound
      ? new ConversionError('Não consegui deixar a animação abaixo de 1,3 MB. Tente um trecho mais curto.', 'LIMITE-1.3MB')
      : new ConversionError('Não consegui deixar a animação abaixo de 500 KB. Tente um trecho mais curto.', 'LIMITE-500KB');

    const webp = inspectWebp(sticker);
    if (!webp.animated || webp.frames < 2) throw new ConversionError('Esse vídeo é curto ou parado demais para virar animação.', 'ANIMACAO');
    if (webp.width !== STICKER_SIZE || webp.height !== STICKER_SIZE) throw new ToolError(`Figurinha saiu com ${webp.width}×${webp.height}.`);

    // Usa a duração real do WebP como relógio de referência do áudio. Assim a trilha Opus
    // termina no mesmo ponto dos quadros, mesmo quando o FPS exige arredondamento de frames.
    const audio = options.withAudio && info.hasAudio
      ? await timed('áudio', () => extractAudio(source, start, webp.durationMs / 1000, join(dir, 'audio.ogg'))).then(
        result => { if (!result.silent) options.onAudio?.(result.audio); return { ...result, error: undefined }; },
        (error: Error) => ({ audio: undefined, silent: false, error }))
      : undefined;
    return {
      sticker, animated: true, durationMs: webp.durationMs,
      trimmed: (total ?? 0) > start + seconds + 0.05, hasAudio: info.hasAudio,
      startSeconds: start, clipSeconds: seconds,
      soundOnly: sticker.length > MAX_ANIMATED_BYTES || seconds > MAX_SECONDS + 0.05,
      audio: audio?.audio, audioSilent: audio?.silent, audioError: audio?.error,
    };
  });
}
