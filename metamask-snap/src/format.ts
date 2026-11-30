import { HOME } from './deployment';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export type Asset = { symbol: string; decimals: number };

// An amount of the home chain's settlement asset. Truncated, never rounded up, so the pot is never
// shown as holding more than it does.
export function money(amount: bigint, asset: Asset = HOME.asset) {
  const unit = 10n ** BigInt(asset.decimals);
  const whole = (amount / unit).toString().replace(/\B(?=(\d{3})+(?!\d))/gu, ',');
  const places = amount >= unit ? 2 : asset.decimals;
  const fraction = (amount % unit).toString().padStart(asset.decimals, '0').slice(0, places).replace(/0+$/u, '');
  return `${fraction ? `${whole}.${fraction}` : whole} ${asset.symbol}`;
}

export function day(seconds: number) {
  const d = new Date(seconds * 1000);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

export function ago(now: number, then: number) {
  const s = Math.max(0, now - then);
  if (s < 60) return 'just now';
  const [n, unit] = s < 3600 ? [s / 60, 'minute'] : s < 86400 ? [s / 3600, 'hour'] : [s / 86400, 'day'];
  const whole = Math.floor(n);
  return `${whole} ${unit}${whole === 1 ? '' : 's'} ago`;
}

export const count = (n: number | bigint) => n.toString().replace(/\B(?=(\d{3})+(?!\d))/gu, ',');

// A decimal string as written in a request, e.g. "1250.5", with its whole part grouped. Never rounded.
export function grouped(decimal: string) {
  const [whole = '', fraction] = decimal.split('.');
  const w = whole.replace(/^0+(?=\d)/u, '').replace(/\B(?=(\d{3})+(?!\d))/gu, ',');
  return fraction === undefined ? w : `${w}.${fraction}`;
}

// An integer in a token's smallest unit, shown in whole tokens with every significant digit.
export function exact(value: bigint, decimals: number) {
  const unit = 10n ** BigInt(decimals);
  const fraction = (value % unit).toString().padStart(decimals, '0').replace(/0+$/u, '');
  return `${count(value / unit)}${fraction ? `.${fraction}` : ''}`;
}

export function moment(ms: number) {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${day(ms / 1000)}, ${hh}:${mm} UTC`;
}
