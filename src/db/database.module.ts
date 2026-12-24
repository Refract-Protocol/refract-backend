import { Module, Global, OnModuleDestroy, Inject } from "@nestjs/common";
import { DatabaseService } from "./database.service";

/**
 * Global module — import once in AppModule, DatabaseService is then
 * injectable everywhere without re-importing DatabaseModule.
 */
@Global()
@Module({
  providers: [DatabaseService],
  exports: [DatabaseService],
})
export class DatabaseModule implements OnModuleDestroy {
  constructor(
    @Inject(DatabaseService) private readonly databaseService: DatabaseService,
  ) {}

  async onModuleDestroy(): Promise<void> {
    if (
      this.databaseService &&
      typeof (this.databaseService as any).close === "function"
    ) {
      await (this.databaseService as any).close();
    }
  }
}