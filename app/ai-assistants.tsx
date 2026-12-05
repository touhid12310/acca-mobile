import React, { useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  Pressable,
  Platform,
  RefreshControl,
  ActivityIndicator,
} from "react-native";
import { Stack, router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as Clipboard from "expo-clipboard";
import {
  Bot,
  Check,
  Copy,
  KeyRound,
  Sparkles,
  Trash2,
} from "lucide-react-native";

import { useTheme } from "../src/contexts/ThemeContext";
import { useToast } from "../src/contexts/NotificationContext";
import { Button, Card, Chip, Input, ScreenHeader } from "../src/components/ui";
import { BrandStrip } from "../src/components";
import mcpService, {
  McpConnection,
  McpOverview,
} from "../src/services/mcpService";
import { radius, spacing } from "../src/constants/theme";

// More → AI assistants: connect Claude, ChatGPT and other MCP apps to
// AccountE, see what is connected and remove it. Same content as web
// Settings → AI assistants. Shows a personal token once, so the screen is in
// Smartlook's PRIVATE_SCREENS.

const FALLBACK_URL = "https://app.accounte.com/mcp";
const MONO = Platform.select({ ios: "Menlo", default: "monospace" });

type ClientKey = "claude" | "chatgpt" | "claude-code" | "other";

const CLIENTS: { key: ClientKey; label: string }[] = [
  { key: "claude", label: "Claude" },
  { key: "chatgpt", label: "ChatGPT" },
  { key: "claude-code", label: "Claude Code" },
  { key: "other", label: "Other apps" },
];

const CAN_DO = [
  "Read your accounts, balances, transactions, budgets, goals, loans, schedules and reports.",
  "Add transactions. They ask first whether to add it to your ledger or save it as a draft for you to review.",
  "Add and edit transfers, accounts, loans and loan payments, goals, budgets, schedules, categories and auto-rules.",
  "Edit, archive and restore transactions. Archived ones can be brought back for 30 days; nothing is deleted for good.",
  "Only while you have Premium. If it ends, connected assistants stop at once.",
];

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

const timeAgo = (iso: string | null) => {
  if (!iso) return "";
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${plural(minutes, "minute", "minutes")} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${plural(hours, "hour", "hours")} ago`;
  return `${plural(Math.round(hours / 24), "day", "days")} ago`;
};

const steps = (
  client: ClientKey,
  url: string,
): { lines: string[]; code?: string; after?: string[]; note?: string } => {
  switch (client) {
    case "chatgpt":
      return {
        lines: [
          "In ChatGPT on the web, open Settings → Apps & Connectors → Advanced settings and turn on Developer mode.",
          "Back in Apps & Connectors, tap Create. Name it AccountE, paste the URL above and choose OAuth for authentication.",
          "Confirm you trust it and tap Create, then Allow on the AccountE page that opens.",
          "In a new chat, pick AccountE from the + menu and ask away.",
        ],
        note: "Developer mode is available on paid ChatGPT plans.",
      };
    case "claude-code":
      return {
        lines: ["Run this in your terminal:"],
        code: `claude mcp add --transport http accounte ${url}`,
        after: [
          "In Claude Code, type /mcp, pick accounte and choose Authenticate. Then Allow on the AccountE page that opens.",
        ],
        note: 'Rather use a token? Create one below and add --header "Authorization: Bearer YOUR_TOKEN" to the command.',
      };
    case "other":
      return {
        lines: [
          "Any app that supports remote MCP servers over HTTP (Cursor, VS Code, Windsurf and others) can connect. If it offers sign-in (OAuth), add the URL and tap Allow. If not, create a token below and send it as a header:",
        ],
        code: JSON.stringify(
          {
            mcpServers: {
              accounte: {
                url,
                headers: { Authorization: "Bearer YOUR_TOKEN" },
              },
            },
          },
          null,
          2,
        ),
      };
    default:
      return {
        lines: [
          "In Claude (claude.ai or the Claude desktop app), open Settings → Connectors.",
          "Tap Add custom connector, name it AccountE and paste the URL above. Leave the advanced settings empty.",
          "Tap Connect, then Allow on the AccountE page that opens.",
          "In a chat, switch AccountE on from the tools menu and ask, for example, “How much did I spend on food this month?”",
        ],
        note: "A connector added on claude.ai also works in Claude Desktop and the Claude mobile apps. On a Team or Enterprise plan, an owner may need to add it first.",
      };
  }
};

function CodeBlock({
  code,
  what,
  onCopy,
}: {
  code: string;
  what: string;
  onCopy: (text: string, what: string) => void;
}) {
  const { colors } = useTheme();
  return (
    <View
      style={[
        styles.code,
        {
          backgroundColor: colors.surfaceVariant,
          borderColor: colors.outlineVariant,
        },
      ]}
    >
      <Text selectable style={[styles.codeText, { color: colors.onSurface }]}>
        {code}
      </Text>
      <Pressable
        onPress={() => onCopy(code, what)}
        hitSlop={8}
        accessibilityLabel={`Copy ${what}`}
        style={[
          styles.codeCopy,
          {
            borderColor: colors.outlineVariant,
            backgroundColor: colors.surface,
          },
        ]}
      >
        <Copy size={14} color={colors.onSurfaceVariant} />
      </Pressable>
    </View>
  );
}

export default function AiAssistantsScreen() {
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [client, setClient] = useState<ClientKey>("claude");
  const [tokenName, setTokenName] = useState("");
  const [newToken, setNewToken] = useState<string | null>(null);

  const { data, isLoading, refetch, isRefetching } = useQuery({
    queryKey: ["mcp-connections"],
    queryFn: async (): Promise<McpOverview | null> => {
      const result = await mcpService.getOverview();
      if (!result.success)
        throw new Error(
          result.error || "Could not load your AI assistant connections",
        );
      return (result.data as any)?.data ?? null;
    },
  });

  const serverUrl = data?.server_url || FALLBACK_URL;
  const hasAccess = data?.has_access !== false;
  const connections: McpConnection[] = data?.connections ?? [];
  const guide = steps(client, serverUrl);

  const copy = async (text: string, what: string) => {
    try {
      await Clipboard.setStringAsync(text);
      toast.success(`${what} copied.`);
    } catch {
      toast.error("Could not copy. Select it and copy it by hand.");
    }
  };

  const createMutation = useMutation({
    mutationFn: async (name: string) => {
      const result = await mcpService.createToken(name);
      const body = result.data as any;
      if (!result.success)
        throw new Error(
          body?.message || result.error || "Could not create the token",
        );
      return body?.data as { token: string };
    },
    onSuccess: (payload) => {
      setNewToken(payload?.token ?? null);
      setTokenName("");
      queryClient.invalidateQueries({ queryKey: ["mcp-connections"] });
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const removeMutation = useMutation({
    mutationFn: async (id: number) => {
      const result = await mcpService.remove(id);
      if (!result.success)
        throw new Error(result.error || "Could not disconnect");
      return id;
    },
    onSuccess: () => {
      toast.success(
        "Disconnected. That assistant can no longer reach AccountE.",
      );
      queryClient.invalidateQueries({ queryKey: ["mcp-connections"] });
    },
    onError: (error: Error) => toast.error(error.message),
  });

  return (
    <View
      style={[
        styles.container,
        {
          backgroundColor: colors.background,
          paddingTop: insets.top,
          paddingBottom: insets.bottom,
        },
      ]}
    >
      <Stack.Screen options={{ headerShown: false }} />
      <BrandStrip />
      <ScrollView
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl
            refreshing={isRefetching}
            onRefresh={refetch}
            tintColor={colors.primary}
          />
        }
      >
        <ScreenHeader
          title="AI assistants"
          subtitle="Use AccountE in Claude, ChatGPT and other AI apps"
          showBack
        />

        {!hasAccess && (
          <Card
            variant="elevated"
            padding="lg"
            radiusSize="xl"
            style={{ gap: spacing.sm }}
          >
            <View style={styles.row}>
              <Sparkles size={20} color={colors.primary} />
              <Text style={[styles.cardTitle, { color: colors.onSurface }]}>
                A Premium feature
              </Text>
            </View>
            <Text style={[styles.body, { color: colors.onSurfaceVariant }]}>
              With Premium, Claude, ChatGPT and other AI apps can answer
              questions about your money and add transactions for you.
            </Text>
            <Button
              label="See plans"
              icon={Sparkles}
              onPress={() => router.push("/billing")}
            />
          </Card>
        )}

        <Card
          variant="elevated"
          padding="lg"
          radiusSize="xl"
          style={{ gap: spacing.sm }}
        >
          <Text style={[styles.body, { color: colors.onSurface }]}>
            Ask things like “What did I spend on groceries last month?” or “Add
            today&apos;s lunch, paid in cash”. The assistant works with your own
            AccountE data and nobody else&apos;s.
          </Text>
          <Text
            style={[
              styles.note,
              { color: colors.onSurfaceVariant, marginHorizontal: 0 },
            ]}
          >
            An app you connect can read and change your AccountE data, and its
            own privacy policy covers what it does with it.
          </Text>
        </Card>

        <Text style={[styles.sectionTitle, { color: colors.onSurfaceVariant }]}>
          MCP Connector
        </Text>
        <Card
          variant="elevated"
          padding="lg"
          radiusSize="xl"
          style={{ gap: spacing.md }}
        >
          <Text selectable style={[styles.url, { color: colors.onSurface }]}>
            {serverUrl}
          </Text>
          <Button
            label="Copy URL"
            icon={Copy}
            variant="secondary"
            onPress={() => copy(serverUrl, "URL")}
          />
        </Card>

        <Text style={[styles.sectionTitle, { color: colors.onSurfaceVariant }]}>
          How to connect
        </Text>
        <View style={styles.chips}>
          {CLIENTS.map(({ key, label }) => (
            <Chip
              key={key}
              label={label}
              selected={client === key}
              onPress={() => setClient(key)}
            />
          ))}
        </View>
        <Card
          variant="elevated"
          padding="lg"
          radiusSize="xl"
          style={{ gap: spacing.sm }}
        >
          {guide.lines.map((line, index) => (
            <Text key={line} style={[styles.body, { color: colors.onSurface }]}>
              {guide.lines.length > 1 || guide.code ? `${index + 1}. ` : ""}
              {line}
            </Text>
          ))}
          {guide.code && (
            <CodeBlock
              code={guide.code}
              what={client === "other" ? "Settings" : "Command"}
              onCopy={copy}
            />
          )}
          {guide.after?.map((line, index) => (
            <Text key={line} style={[styles.body, { color: colors.onSurface }]}>
              {`${guide.lines.length + index + 1}. `}
              {line}
            </Text>
          ))}
          {guide.note && (
            <Text
              style={[
                styles.note,
                { color: colors.onSurfaceVariant, marginHorizontal: 0 },
              ]}
            >
              {guide.note}
            </Text>
          )}
        </Card>

        <Text style={[styles.sectionTitle, { color: colors.onSurfaceVariant }]}>
          What assistants can do
        </Text>
        <Card
          variant="elevated"
          padding="lg"
          radiusSize="xl"
          style={{ gap: spacing.sm }}
        >
          {CAN_DO.map((line) => (
            <View key={line} style={styles.checkRow}>
              <Check size={16} color={colors.tertiary} strokeWidth={2.4} />
              <Text style={[styles.body, { color: colors.onSurface, flex: 1 }]}>
                {line}
              </Text>
            </View>
          ))}
        </Card>

        {hasAccess && (
          <>
            <Text
              style={[styles.sectionTitle, { color: colors.onSurfaceVariant }]}
            >
              Personal token
            </Text>
            <Card
              variant="elevated"
              padding="lg"
              radiusSize="xl"
              style={{ gap: spacing.md }}
            >
              <Text style={[styles.body, { color: colors.onSurfaceVariant }]}>
                For Claude Code or apps without sign-in. It only opens
                AccountE&apos;s AI tools, and you see it once.
              </Text>
              {newToken ? (
                <View style={{ gap: spacing.sm }}>
                  <CodeBlock code={newToken} what="Token" onCopy={copy} />
                  <Text style={[styles.body, { color: colors.onSurface }]}>
                    Copy it now: you won&apos;t see it again. Treat it like a
                    password.
                  </Text>
                  <Button
                    label="Done"
                    variant="ghost"
                    onPress={() => setNewToken(null)}
                  />
                </View>
              ) : (
                <>
                  <Input
                    value={tokenName}
                    onChangeText={setTokenName}
                    placeholder="Name it, e.g. Claude Code"
                    maxLength={60}
                    icon={KeyRound}
                    autoCapitalize="words"
                    returnKeyType="done"
                  />
                  <Button
                    label="Create token"
                    icon={KeyRound}
                    loading={createMutation.isPending}
                    disabled={!tokenName.trim() || createMutation.isPending}
                    onPress={() => createMutation.mutate(tokenName.trim())}
                  />
                </>
              )}
            </Card>
          </>
        )}

        <Text style={[styles.sectionTitle, { color: colors.onSurfaceVariant }]}>
          Connected
        </Text>
        {isLoading ? (
          <ActivityIndicator
            color={colors.primary}
            style={{ marginVertical: spacing.lg }}
          />
        ) : connections.length === 0 ? (
          <Text style={[styles.note, { color: colors.onSurfaceVariant }]}>
            Nothing is connected yet.
          </Text>
        ) : (
          <Card variant="elevated" padding={0} radiusSize="xl">
            {connections.map((connection, index) => {
              const Icon = connection.kind === "token" ? KeyRound : Bot;
              return (
                <View
                  key={connection.id}
                  style={[
                    styles.connectionRow,
                    {
                      borderBottomColor: colors.outlineVariant,
                      borderBottomWidth:
                        index === connections.length - 1
                          ? 0
                          : StyleSheet.hairlineWidth,
                    },
                  ]}
                >
                  <Icon size={20} color={colors.primary} />
                  <View style={{ flex: 1, gap: 3 }}>
                    <Text
                      style={[
                        styles.connectionTitle,
                        { color: colors.onSurface },
                      ]}
                      numberOfLines={1}
                    >
                      {connection.name}
                    </Text>
                    <Text
                      style={[
                        styles.connectionMeta,
                        { color: colors.onSurfaceVariant },
                      ]}
                    >
                      {connection.kind === "token"
                        ? "Personal token"
                        : "Signed in with Allow"}
                      {connection.created_at
                        ? ` · added ${timeAgo(connection.created_at)}`
                        : ""}
                    </Text>
                    <Text
                      style={[
                        styles.connectionMeta,
                        { color: colors.onSurfaceVariant },
                      ]}
                    >
                      {connection.last_used_at
                        ? `Used ${timeAgo(connection.last_used_at)} · ${plural(connection.calls ?? 0, "request", "requests")}`
                        : "Not used yet"}
                    </Text>
                  </View>
                  <Pressable
                    onPress={() => removeMutation.mutate(connection.id)}
                    disabled={removeMutation.isPending}
                    hitSlop={8}
                    style={[
                      styles.deleteButton,
                      { borderColor: colors.outlineVariant },
                    ]}
                    accessibilityLabel={`Disconnect ${connection.name}`}
                  >
                    <Trash2 size={16} color={colors.onSurfaceVariant} />
                  </Pressable>
                </View>
              );
            })}
          </Card>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  scrollContent: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.xxl,
    gap: spacing.md,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  cardTitle: {
    fontSize: 16,
    fontWeight: "700",
  },
  body: {
    fontSize: 14,
    lineHeight: 20,
  },
  sectionTitle: {
    fontSize: 11,
    fontWeight: "700",
    letterSpacing: 0.6,
    textTransform: "uppercase",
    marginTop: spacing.sm,
    marginLeft: spacing.xs,
  },
  note: {
    fontSize: 12,
    lineHeight: 17,
    marginHorizontal: spacing.xs,
  },
  url: {
    fontFamily: MONO,
    fontSize: 14,
  },
  chips: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.sm,
  },
  code: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.md,
    padding: spacing.md,
    paddingRight: 44,
  },
  codeText: {
    fontFamily: MONO,
    fontSize: 12.5,
    lineHeight: 18,
  },
  codeCopy: {
    position: "absolute",
    top: 8,
    right: 8,
    width: 30,
    height: 30,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  checkRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: spacing.sm,
  },
  connectionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  connectionTitle: {
    fontSize: 14,
    fontWeight: "700",
  },
  connectionMeta: {
    fontSize: 12,
  },
  deleteButton: {
    width: 34,
    height: 34,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: StyleSheet.hairlineWidth,
  },
});
