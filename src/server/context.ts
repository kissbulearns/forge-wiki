import * as path from 'node:path';
import { type Config, type Loaded, resolveIn } from './config';
import { Store } from './store';
import type { KeyPaths } from './util/seal';
import { secret } from './util/secrets';

/** Everything a module needs, passed explicitly. There are no other globals. */
export interface Ctx {
  cfg: Config;
  home: string;
  store: Store;
  dataDir: string;
  secretsFile: string;
  keys: KeyPaths;
  secret(name: string): string | undefined;
}

export function makeCtx(loaded: Loaded): Ctx {
  const { cfg, home } = loaded;
  const secretsFile = resolveIn(home, cfg.secretsFile);
  const dataDir = path.resolve(resolveIn(home, cfg.dataDir));
  const store = new Store(dataDir);
  const keys: KeyPaths = {
    publicKey: path.join(dataDir, 'keys', 'sealing-public.pem'),
    privateKey: secret(secretsFile, 'FORGEWIKI_SEALING_PRIVATE_KEY_FILE') || path.join(dataDir, 'keys', 'sealing-private.pem'),
  };
  return { cfg, home, store, dataDir, secretsFile, keys, secret: (n) => secret(secretsFile, n) };
}
