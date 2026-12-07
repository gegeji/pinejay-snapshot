export interface ResponsePayload {
  questionId: string;
  value: string;
  userId: string | null;
  channelType: string;
  platformId: string;
  threadId: string | null;
}

/**
 * Result of applying one interactive response.
 *
 * `claimed-without-ack` is intentionally distinct from `acknowledge`: an
 * unauthorized click belongs to a handler (so later handlers must not see it),
 * but the channel must leave the original controls intact for an authorized
 * user. `unclaimed` lets dispatch continue to the next handler in the chain.
 */
export type ResponseDisposition = 'acknowledge' | 'claimed-without-ack' | 'unclaimed';

export type ResponseHandler = (payload: ResponsePayload) => Promise<ResponseDisposition>;

export interface NamedResponseHandler {
  name: string;
  handle: ResponseHandler;
}

export interface ResponseHandlerContribution {
  componentId: string;
  handlers: readonly NamedResponseHandler[];
}
