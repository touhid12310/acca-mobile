import { apiRequest, getAuthToken } from "../config/api";
import { ApiResponse } from "../types";

export type McpConnection = {
  id: number;
  name: string;
  // app = signed in with "Allow" (OAuth); token = a personal token
  kind: "app" | "token";
  calls: number;
  created_at: string | null;
  last_used_at: string | null;
};

export type McpOverview = {
  server_url: string;
  has_access: boolean;
  connections: McpConnection[];
};

// AI assistants (MCP): Claude, ChatGPT and other apps connected to AccountE.
export const mcpService = {
  getOverview: async (): Promise<ApiResponse<{ data: McpOverview }>> => {
    const token = await getAuthToken();
    return apiRequest("/mcp/connections", { method: "GET", token });
  },

  // The only response that ever carries the plain token.
  createToken: async (
    name: string,
  ): Promise<
    ApiResponse<{
      message?: string;
      data: { token: string; connection: McpConnection };
    }>
  > => {
    const token = await getAuthToken();
    return apiRequest("/mcp/tokens", {
      method: "POST",
      body: JSON.stringify({ name }),
      token,
    });
  },

  remove: async (id: number): Promise<ApiResponse<{ message?: string }>> => {
    const token = await getAuthToken();
    return apiRequest(`/mcp/connections/${id}`, { method: "DELETE", token });
  },
};

export default mcpService;
