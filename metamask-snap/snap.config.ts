import type { SnapConfig } from '@metamask/snaps-cli';

const config: SnapConfig = {
  input: 'src/index.tsx',
  server: { port: 8080 },
  // The Buffer check matches the SapperBurnBuffer address key; the Snap never touches Buffer.
  stats: { buffer: false },
};

export default config;
