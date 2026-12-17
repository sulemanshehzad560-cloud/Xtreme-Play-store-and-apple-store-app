import { useState } from "react";
import { View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { Button, Card, ErrorText, InlineLoader, Input, Row, Screen, Text } from "@/components/ui";
import { api } from "@/lib/api";
import { when } from "@/lib/format";
import { colors, fonts, space } from "@/lib/theme";
import { useApi } from "@/lib/useApi";
import { t } from "@/lib/i18n";

interface Ticket {
  id: string;
  reference: string;
  categoryLabel: string;
  description: string;
  status: "open" | "in_progress" | "resolved" | "closed";
  resolution: string | null;
  createdAt: string;
  booking: { reference: string | null } | null;
  messages: { id: string; authorName: string; mine: boolean; body: string; createdAt: string }[];
  penalties: { id: string; minutesLate: number; amountAed: number; status: "applied" | "under_review" | "waived"; note: string | null }[];
}

const STATUS: Record<Ticket["status"], string> = { open: "Open", in_progress: "Support is on it", resolved: "Resolved", closed: "Closed" };
const PENALTY: Record<Ticket["penalties"][number]["status"], string> = { applied: "Penalty applies", under_review: "Penalty on hold for review", waived: "Penalty waived" };

/** One reported issue and the conversation with the support team. */
export default function TicketScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { data, setData } = useApi<Ticket>(`/tickets/${id}`);
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!data) {
    return (
      <Screen edges={["left", "right"]}>
        <InlineLoader label={t("Loading…")} />
      </Screen>
    );
  }

  async function send() {
    if (!reply.trim()) return;
    setBusy(true);
    setError(null);
    try {
      setData(await api<Ticket>(`/tickets/${id}/messages`, { body: { body: reply.trim() } }));
      setReply("");
    } catch (e) {
      setError(e instanceof Error ? e.message : t("Could not send"));
    } finally {
      setBusy(false);
    }
  }

  const done = data.status === "resolved" || data.status === "closed";
  return (
    <Screen edges={["left", "right"]}>
      <Card tone="ink">
        <Text style={{ color: colors.goldBright, fontFamily: fonts.bold, fontSize: 12, letterSpacing: 1 }}>
          {data.reference}
          {data.booking?.reference ? ` · ${data.booking.reference}` : ""}
        </Text>
        <Text style={{ color: "#fff", fontFamily: fonts.extrabold, fontSize: 20 }}>{t(data.categoryLabel)}</Text>
        <Text style={{ color: done ? colors.successLine : colors.goldBright, fontFamily: fonts.bold, fontSize: 13 }}>{t(STATUS[data.status])}</Text>
      </Card>
      {data.penalties.map((p) => (
        <Card key={p.id} tone={p.status === "applied" ? "plain" : "gold"}>
          <Text variant="label">{t("LATE START")}</Text>
          <Text style={{ fontFamily: fonts.bold }}>
            {t(PENALTY[p.status])} · {t("{0} min late · AED {1}", { 0: p.minutesLate, 1: p.amountAed })}
          </Text>
          {p.note ? <Text variant="small">{p.note}</Text> : null}
        </Card>
      ))}
      <Bubble mine name={t("You")} at={data.createdAt} body={data.description} />
      {data.messages.map((m) => (
        <Bubble key={m.id} mine={m.mine} name={m.authorName} at={m.createdAt} body={m.body} />
      ))}
      {data.resolution ? (
        <Card tone="gold">
          <Text variant="label">{t("RESOLUTION")}</Text>
          <Text>{data.resolution}</Text>
        </Card>
      ) : null}
      {data.status !== "closed" ? (
        <Card>
          <Input label={t("Add an update")} value={reply} onChangeText={setReply} multiline maxLength={2000} style={{ minHeight: 80, textAlignVertical: "top" }} />
          <ErrorText error={error} />
          <Button title={t("Send")} onPress={send} loading={busy} disabled={!reply.trim()} />
        </Card>
      ) : null}
    </Screen>
  );
}

function Bubble({ mine, name, at, body }: { mine: boolean; name: string; at: string; body: string }) {
  return (
    <Row style={{ justifyContent: mine ? "flex-end" : "flex-start" }}>
      <View
        style={{
          maxWidth: "85%",
          backgroundColor: mine ? colors.goldSoft : colors.surface,
          borderRadius: 16,
          padding: space(3),
          gap: 4,
          borderWidth: 1,
          borderColor: colors.border,
        }}
      >
        <Text variant="small">
          {name} · {when(at)}
        </Text>
        <Text>{body}</Text>
      </View>
    </Row>
  );
}
