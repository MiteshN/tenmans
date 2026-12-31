// Settings from the environment. See .env.example for what each one is.

export type Config = {
  port: number;
  publicUrl: string;
  dataDir: string;
  discord: { token: string; clientId: string; clientSecret: string; guildId: string; channelId: string | null; adminRoleId: string | null };
  henrikKey: string | null;
};

export function loadConfig(env = process.env): Config {
  const missing: string[] = [];
  const required = (name: string) => {
    const value = env[name]?.trim();
    if (!value) missing.push(name);
    return value ?? '';
  };
  const optional = (name: string) => env[name]?.trim() || null;
  const config: Config = {
    port: Number(env.PORT ?? 8080),
    publicUrl: required('PUBLIC_URL').replace(/\/+$/, ''),
    dataDir: env.DATA_DIR ?? 'data',
    discord: {
      token: required('DISCORD_TOKEN'),
      clientId: required('DISCORD_CLIENT_ID'),
      clientSecret: required('DISCORD_CLIENT_SECRET'),
      guildId: required('DISCORD_GUILD_ID'),
      channelId: optional('DISCORD_CHANNEL_ID'),
      adminRoleId: optional('DISCORD_ADMIN_ROLE_ID'),
    },
    henrikKey: optional('HENRIK_API_KEY'),
  };
  if (missing.length > 0) {
    throw new Error(`Missing settings: ${missing.join(', ')}. Copy .env.example to .env and fill them in, or try "npm run demo".`);
  }
  return config;
}
