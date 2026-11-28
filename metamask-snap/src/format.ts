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

export const count = (n: number) => n.toString().replace(/\B(?=(\d{3})+(?!\d))/gu, ',');
