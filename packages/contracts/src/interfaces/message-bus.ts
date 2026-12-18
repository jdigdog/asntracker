import type { QueueMessage } from '../messages';

/** Publishes queue messages. The worker routes each type to its queue. */
export interface MessageBus {
  send(message: QueueMessage, options?: { delaySeconds?: number }): Promise<void>;
  sendBatch(messages: QueueMessage[]): Promise<void>;
}
