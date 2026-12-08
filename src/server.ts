import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ZendeskClient, type ZendeskClientOptions } from './zendesk/client.js';
import { registerTools } from './tools/zendesk.js';
import { PACKAGE_VERSION } from './version.js';

export interface CreateServerOptions {
  client?: ZendeskClient;
  clientOptions?: ZendeskClientOptions;
}

let defaultClient: ZendeskClient | undefined;

/**
 * Process-wide client built from the environment. Sharing it means the
 * outbound concurrency limit applies across all sessions, also when a server
 * instance is created per HTTP request.
 */
export function getDefaultClient(): ZendeskClient {
  defaultClient ??= new ZendeskClient();
  return defaultClient;
}

export function createServer(options: CreateServerOptions = {}): McpServer {
  const server = new McpServer({
    name: 'zendesk',
    version: PACKAGE_VERSION,
  });

  const client =
    options.client ?? (options.clientOptions ? new ZendeskClient(options.clientOptions) : getDefaultClient());
  registerTools(server, client);

  return server;
}
