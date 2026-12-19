import { useState } from "react";
import { Text as RNText, View } from "react-native";
import { router } from "expo-router";
import { Card, Chip, InlineLoader, ListItem, Row, Screen, Text } from "@/components/ui";
import { aed, STATUS_LABEL, when } from "@/lib/format";
import { colors, fonts, radius, space } from "@/lib/theme";
import type { Booking } from "@/lib/types";
import { useApi } from "@/lib/useApi";
import { t } from "@/lib/i18n";

type Entry =
  | { type: "collected"; id: string; at: string; amountAed: number; bookingId: string; reference: string; service: string; area: string | null }
  | { type: "handover"; id: string; at: string; amountAed: number; note: string | null; receivedBy: string };

interface Account {
  collectedAed: number;
  handedOverAed: number;
  heldAed: number;
  jobs: { completed: number; completedThisMonth: number; hoursThisMonth: number };
  entries: Entry[];
}

/** Cash this staff member holds for Xtreme, and the jobs they have done. */
export default function MyAccount() {
  const account = useApi<Account>("/staff/me/account");
  const past = useApi<Booking[]>("/staff/me/jobs?scope=past");
  const [view, setView] = useState<"cash" | "jobs">("cash");
  const a = account.data;
  if (!a) {
    return (
      <Screen edges={["left", "right"]}>
        <InlineLoader label={t("Loading…")} />
      </Screen>
    );
  }
  return (
    <Screen edges={["left", "right"]}>
      <Card tone="ink">
        <RNText style={{ color: "#A79E8D", fontFamily: fonts.semibold, fontSize: 12, letterSpacing: 1 }}>{t("CASH YOU HOLD FOR XTREME")}</RNText>
        <RNText style={{ color: a.heldAed > 0 ? colors.goldBright : "#fff", fontFamily: fonts.extrabold, fontSize: 34 }}>{aed(a.heldAed)}</RNText>
        <RNText style={{ color: "#CFC8BA", fontFamily: fonts.medium, fontSize: 13 }}>
          {a.heldAed > 0 ? t("Hand this cash to the Xtreme office. It's cleared here once the office records it.") : t("You hold no cash for Xtreme. Thank you!")}
        </RNText>
        <Row style={{ gap: space(2) }}>
          <Stat value={aed(a.collectedAed)} label={t("Collected")} />
          <Stat value={aed(a.handedOverAed)} label={t("Handed over")} />
        </Row>
      </Card>
      <Row style={{ gap: space(2) }}>
        <Stat light value={String(a.jobs.completedThisMonth)} label={t("Jobs this month")} />
        <Stat light value={`${a.jobs.hoursThisMonth} h`} label={t("Hours this month")} />
        <Stat light value={String(a.jobs.completed)} label={t("Jobs in total")} />
      </Row>
      <Row style={{ gap: space(2) }}>
        <Chip label={t("Cash history")} selected={view === "cash"} onPress={() => setView("cash")} />
        <Chip label={t("Job history")} selected={view === "jobs"} onPress={() => setView("jobs")} />
      </Row>
      {view === "cash" ? (
        a.entries.length ? (
          <Card style={{ gap: 0, paddingVertical: space(1) }}>
            {a.entries.map((e) =>
              e.type === "collected" ? (
                <ListItem
                  key={e.id}
                  icon="💵"
                  title={`${t("Cash from customer")} · ${aed(e.amountAed)}`}
                  subtitle={`${when(e.at)} · ${e.reference} · ${t(e.service)}${e.area ? ` · ${t(e.area)}` : ""}`}
                  onPress={() => router.push(`/job/${e.bookingId}`)}
                />
              ) : (
                <ListItem
                  key={e.id}
                  icon="✓"
                  title={`${t("Handed to the office")} · ${aed(e.amountAed)}`}
                  subtitle={`${when(e.at)} · ${t("received by {0}", { 0: e.receivedBy })}${e.note ? ` · ${e.note}` : ""}`}
                />
              ),
            )}
          </Card>
        ) : (
          <Card style={{ alignItems: "center", paddingVertical: space(6) }}>
            <Text variant="muted">{t("No cash collected yet.")}</Text>
          </Card>
        )
      ) : past.data?.length ? (
        <Card style={{ gap: 0, paddingVertical: space(1) }}>
          {past.data.map((j) => (
            <ListItem
              key={j.id}
              icon={j.status === "completed" ? "✓" : "✕"}
              danger={j.status !== "completed"}
              title={`${t(j.service.name)} · ${j.reference}`}
              subtitle={`${when(j.scheduledAt)} · ${[j.address.building, j.address.area && t(j.address.area)].filter(Boolean).join(", ")} · ${STATUS_LABEL[j.status]}`}
              onPress={() => router.push(`/job/${j.id}`)}
            />
          ))}
        </Card>
      ) : (
        <Card style={{ alignItems: "center", paddingVertical: space(6) }}>
          <Text variant="muted">{past.loading ? t("Loading…") : t("No finished jobs yet.")}</Text>
        </Card>
      )}
    </Screen>
  );
}

function Stat({ value, label, light }: { value: string; label: string; light?: boolean }) {
  return (
    <View style={{ flex: 1, backgroundColor: light ? colors.surface : "#1F1B13", borderRadius: radius.md, paddingVertical: space(2), paddingHorizontal: space(3), borderWidth: light ? 1 : 0, borderColor: colors.border }}>
      <RNText style={{ color: light ? colors.text : "#fff", fontFamily: fonts.extrabold, fontSize: 17 }}>{value}</RNText>
      <RNText style={{ color: light ? colors.muted : "#A79E8D", fontFamily: fonts.medium, fontSize: 11 }}>{label}</RNText>
    </View>
  );
}
