// Copia os números do repositório no GitHub para arquivos CSV/JSON (rodado todo dia pelo workflow "tráfego").
// O GitHub só guarda views e clones por 14 dias; aqui cada dia vira uma linha que não se perde.
//
//   node scripts/arquivar-trafego.mjs <pasta> [dono/repo]
//
// TRAFFIC_TOKEN: token com leitura da administração do repositório (views, clones, origens, páginas).
// GITHUB_TOKEN:  token comum (estrelas, forks, downloads das releases). Sem nenhum, usa o acesso anônimo.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [dir = 'arquivo', repoArg] = process.argv.slice(2);
const repo = repoArg || process.env.GITHUB_REPOSITORY;
if (!repo) { console.error('Informe o repositório (dono/repo) ou defina GITHUB_REPOSITORY.'); process.exit(1); }
const trafficToken = process.env.TRAFFIC_TOKEN;
const publicToken = process.env.GITHUB_TOKEN || trafficToken;
const today = new Date().toISOString().slice(0, 10);

async function api(path, token) {
  const response = await fetch(`https://api.github.com/repos/${repo}${path}`, {
    headers: {
      'User-Agent': 'arquivar-trafego', Accept: 'application/vnd.github+json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`GitHub respondeu ${response.status} para ${path}`);
  return response.json();
}

/**
 * Junta linhas novas a um CSV, trocando as que têm a mesma chave (as primeiras `keys` colunas).
 * Assim o dia de hoje, ainda incompleto, é corrigido na próxima rodada.
 */
export function mergeCsv(current, header, rows, keys = 1) {
  const byKey = new Map();
  for (const line of current.split(/\r?\n/).slice(1)) if (line.trim()) byKey.set(line.split(',').slice(0, keys).join(','), line);
  for (const row of rows) byKey.set(row.slice(0, keys).join(','), row.join(','));
  const lines = [...byKey.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, line]) => line);
  return `${[header, ...lines].join('\n')}\n`;
}

function updateCsv(file, header, rows, keys) {
  const path = join(dir, file);
  writeFileSync(path, mergeCsv(existsSync(path) ? readFileSync(path, 'utf8') : '', header, rows, keys));
}

/** Nome sem vírgula nem quebra de linha, para caber numa coluna do CSV. */
const cell = value => String(value ?? '').replace(/[,\r\n]+/g, ' ');

async function main() {
  mkdirSync(join(dir, 'origens'), { recursive: true });
  mkdirSync(join(dir, 'paginas'), { recursive: true });

  const info = await api('', publicToken);
  updateCsv('totais.csv', 'dia,estrelas,forks,observadores,issues_abertas',
    [[today, info.stargazers_count, info.forks_count, info.subscribers_count, info.open_issues_count]]);

  const releases = await api('/releases?per_page=100', publicToken);
  updateCsv('downloads.csv', 'dia,versao,arquivo,downloads',
    releases.flatMap(r => (r.assets ?? []).map(a => [today, cell(r.tag_name), cell(a.name), a.download_count])), 3);

  if (!trafficToken) {
    console.log('::notice::Sem o segredo TRAFFIC_TOKEN: gravei só estrelas, forks e downloads. Views e clones ficaram de fora.');
  } else {
    const day = entry => entry.timestamp.slice(0, 10);
    const views = await api('/traffic/views', trafficToken);
    updateCsv('views.csv', 'dia,views,unicos', views.views.map(v => [day(v), v.count, v.uniques]));
    const clones = await api('/traffic/clones', trafficToken);
    updateCsv('clones.csv', 'dia,clones,unicos', clones.clones.map(c => [day(c), c.count, c.uniques]));
    // Origens e páginas vêm como o total dos últimos 14 dias: uma foto por dia.
    writeFileSync(join(dir, 'origens', `${today}.json`), `${JSON.stringify(await api('/traffic/popular/referrers', trafficToken), null, 1)}\n`);
    writeFileSync(join(dir, 'paginas', `${today}.json`), `${JSON.stringify(await api('/traffic/popular/paths', trafficToken), null, 1)}\n`);
  }

  writeFileSync(join(dir, 'README.md'), [
    `# Números de ${repo}`, '',
    'Copiados todo dia pelo workflow "tráfego" (o GitHub só guarda views e clones por 14 dias).', '',
    '- `views.csv`, `clones.csv`: por dia (total e visitantes únicos).',
    '- `totais.csv`: estrelas, forks, observadores e issues abertas em cada dia.',
    '- `downloads.csv`: downloads acumulados de cada arquivo de cada release. O `.zip` é baixado por pessoas;',
    '  o `.tar.gz` é baixado pela atualização automática, então conta os bots que se atualizaram para a versão.',
    '- `origens/`, `paginas/`: de onde vieram as visitas e as páginas mais vistas (soma dos 14 dias anteriores).', '',
  ].join('\n'));
  console.log(`Números de ${today} gravados em ${dir}.`);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  main().catch(error => { console.error(error.message); process.exit(1); });
}
