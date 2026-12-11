export interface ModuleConfig {
  enabled: boolean;
  [key: string]: unknown;
}

export interface ModuleStatus {
  moduleName: string;
  enabled: boolean;
  config: ModuleConfig;
  [key: string]: unknown;
}

// base contract shared by ageverify and massjoin modules for uniform antiraid orchestration
export abstract class BaseModule<T extends ModuleConfig = ModuleConfig> {
  public moduleName: string;
  protected configs: Map<string, T> = new Map<string, T>();

  constructor(moduleName: string) {
    this.moduleName = moduleName;
  }

  // returns the synchronous cached or default guild configuration
  public abstract getConfig(guildId: string): T;

  // asynchronously hydrates guild configuration from redis or backing storage; subclasses override for remote lookup
  public async getConfigAsync(guildId: string): Promise<T> {
    return Promise.resolve(this.getConfig(guildId));
  }

  // merges and persists partial configuration updates for a guild
  public abstract updateConfig(guildId: string, newConfig: Partial<T>): Promise<boolean>;

  // synchronizes configurations from backing storage; called periodically by AntiRaidManager
  public abstract syncConfigs(): Promise<void>;

  // returns normalized module status for commands and interactive panels
  public getStatus(guildId: string): ModuleStatus {
    const config = this.getConfig(guildId);
    return {
      moduleName: this.moduleName,
      enabled: config.enabled,
      config,
    };
  }

  // writes a configuration directly into the l1 memory cache
  public setCache(guildId: string, config: T): void {
    this.configs.set(guildId, config);
  }

  // removes a guild configuration from the l1 memory cache
  public clearCache(guildId: string): void {
    this.configs.delete(guildId);
  }

  // enables or disables the module for a guild
  public async toggleModule(guildId: string, enabled: boolean): Promise<boolean> {
    return this.updateConfig(guildId, { enabled } as Partial<T>);
  }

  // disables the module for a guild during guild leave or emergency shutdown
  public async disable(guildId: string): Promise<boolean> {
    return this.toggleModule(guildId, false);
  }
}
