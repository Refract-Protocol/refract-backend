import { Injectable, Logger } from '@nestjs/common';
import { FeedDefinitionsService } from '../../feeds/feed-definitions.service';

@Injectable()
export class ConsensusService {
  private readonly logger = new Logger(ConsensusService.name);

  constructor(private readonly feedDefinitionsService: FeedDefinitionsService) {}

  /**
   * Runs a single consensus tick.
   *
   * Feed definitions are read through the cached accessor on
   * `FeedDefinitionsService` so that a warm cache does not issue a
   * database query on every tick. The cache is invalidated by the
   * feed-definitions service whenever a definition is created, updated
   * or deleted, so changes are picked up on the next tick.
   */
  async tick(): Promise<void> {
    const definitions = await this.feedDefinitionsService.getCachedDefinitions();

    if (!definitions || definitions.length === 0) {
      this.logger.debug('No oracle feed definitions available for consensus tick');
      return;
    }

    for (const definition of definitions) {
      await this.processDefinition(definition);
    }
  }

  private async processDefinition(definition: any): Promise<void> {
    // Existing per-definition consensus processing logic.
    this.logger.debug(`Processing oracle feed definition ${definition?.id ?? definition?.feedId}`);
  }
}