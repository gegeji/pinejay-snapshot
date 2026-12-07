import type { RequestFrame, ResponseFrame } from '../../shared/contracts/shared/ncl-frame.js';

export interface Transport {
  sendFrame(req: RequestFrame): Promise<ResponseFrame>;
}
