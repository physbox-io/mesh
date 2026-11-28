/** A cloth solver helper thread (utils/cloth/clothPool), started by the physics worker. */
import { runClothHelper } from '../utils/cloth/clothHelper';

runClothHelper(
  (m) => self.postMessage(m),
  (cb) => { self.onmessage = (e: MessageEvent) => cb(e.data); },
);
