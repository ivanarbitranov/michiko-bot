// Приём уведомлений об оплате от Prodamus.
//
// Prodamus шлёт POST (application/x-www-form-urlencoded, ключи в PHP-стиле:
// products[0][name]=…) и заголовок Sign = HMAC-SHA256 от JSON тела,
// отсортированного по ключам, со всеми значениями-строками.
//
// Воркер секрет НЕ знает: он собирает тот самый JSON и отдаёт его вместе с Sign
// в Supabase-функцию ingest_prodamus, которая проверяет подпись своим секретом
// (private.settings) и записывает заказ. Подделать продажу без секрета нельзя.

type Json = string | Json[] | { [k: string]: Json };

/** PHP-подобный разбор `a[b][0]=x` в вложенный объект. */
export function parsePhpForm(body: string): Record<string, Json> {
  const root: Record<string, Json> = {};
  const params = new URLSearchParams(body);
  for (const [rawKey, value] of params) {
    const m = rawKey.match(/^([^\[]+)((?:\[[^\]]*\])*)$/);
    const path = m ? [m[1], ...Array.from(m[2].matchAll(/\[([^\]]*)\]/g), (x) => x[1])] : [rawKey];
    let node: any = root;
    for (let i = 0; i < path.length; i++) {
      const k = path[i];
      if (i === path.length - 1) {
        node[k] = value;
      } else {
        if (typeof node[k] !== 'object' || node[k] === null) node[k] = {};
        node = node[k];
      }
    }
  }
  return normalize(root) as Record<string, Json>;
}

/** Объекты с ключами 0..n-1 превращаем в массивы (как json_encode в PHP), ключи сортируем. */
function normalize(v: any): Json {
  if (v === null || v === undefined) return '';
  if (typeof v !== 'object') return String(v);
  if (Array.isArray(v)) return v.map(normalize);
  const keys = Object.keys(v);
  const isList = keys.length > 0 && keys.every((k, i) => k === String(i));
  if (isList) return keys.map((k) => normalize(v[k]));
  const out: Record<string, Json> = {};
  for (const k of keys.sort(phpKeyCompare)) out[k] = normalize(v[k]);
  return out;
}

// ksort в PHP 8 (SORT_REGULAR): числовые ключи сравниваются как числа, остальные как строки.
function phpKeyCompare(a: string, b: string): number {
  const na = /^-?\d+$/.test(a), nb = /^-?\d+$/.test(b);
  if (na && nb) return Number(a) - Number(b);
  return a < b ? -1 : a > b ? 1 : 0;
}

export type IngestResult = {
  ok: boolean;
  inserted?: boolean;
  error?: string;
  skipped?: string;
  amount?: number;
  product?: string;
  today_count?: number;
  today_net?: number;
  month_net?: number;
};

export async function handleProdamus(
  request: Request,
  env: { SUPABASE_URL: string; SUPABASE_ANON_KEY: string; BOT_TOKEN: string; ADMIN_TG_ID?: string },
  waitUntil: (p: Promise<unknown>) => void,
): Promise<Response> {
  const raw = await request.text();
  const sign = request.headers.get('sign') || request.headers.get('Sign') || '';

  let data: Record<string, Json>;
  const ctype = request.headers.get('content-type') || '';
  if (ctype.includes('application/json')) {
    try { data = normalize(JSON.parse(raw)) as Record<string, Json>; } catch { return new Response('bad json', { status: 400 }); }
  } else {
    data = parsePhpForm(raw);
  }

  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/ingest_prodamus`, {
    method: 'POST',
    headers: {
      apikey: env.SUPABASE_ANON_KEY,
      Authorization: `Bearer ${env.SUPABASE_ANON_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ p_body: JSON.stringify(data), p_sign: sign }),
  });

  if (!res.ok) {
    console.error('ingest_prodamus http', res.status, await res.text());
    // 500 → Prodamus повторит уведомление позже, продажа не потеряется.
    return new Response('db error', { status: 500 });
  }
  const r = (await res.json()) as IngestResult;
  if (!r.ok) {
    console.error('ingest_prodamus rejected', r.error);
    return new Response(r.error || 'rejected', { status: r.error === 'bad_sign' ? 403 : 500 });
  }

  if (r.inserted && env.ADMIN_TG_ID) {
    waitUntil(notifyAdmin(env, r));
  }
  return new Response('success', { status: 200 });
}

const rub = (n?: number) => Math.round(Number(n || 0)).toLocaleString('ru-RU') + ' ₽';

async function notifyAdmin(env: { BOT_TOKEN: string; ADMIN_TG_ID?: string }, r: IngestResult) {
  const text =
    `💰 Продажа ${rub(r.amount)}${r.product ? ` · ${r.product}` : ''}\n` +
    `Сегодня: ${r.today_count} шт · ${rub(r.today_net)} чистыми\n` +
    `Месяц: ${rub(r.month_net)} чистыми`;
  try {
    await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: env.ADMIN_TG_ID, text, disable_notification: false }),
    });
  } catch (e) {
    console.error('notifyAdmin', e);
  }
}
