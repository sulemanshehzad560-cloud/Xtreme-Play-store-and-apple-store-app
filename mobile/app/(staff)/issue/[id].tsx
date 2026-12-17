import { useState } from "react";
import { router, useLocalSearchParams } from "expo-router";
import { Button, Card, ErrorText, Input, Notice, OptionCard, Screen, StickyFooter, Text } from "@/components/ui";
import { api } from "@/lib/api";
import { t } from "@/lib/i18n";

/** What staff can report from a job. The customer-side ones put a lateness penalty on hold. */
const CATEGORIES: { key: string; title: string; subtitle: string }[] = [
  { key: "customer_not_home", title: "Customer not home", subtitle: "No answer at the door or on the phone" },
  { key: "no_access", title: "Can't get in", subtitle: "Security, parking, gate or building access" },
  { key: "customer_delayed", title: "Customer asked us to wait", subtitle: "They asked to start later or to come back" },
  { key: "extra_work_requested", title: "Customer wants extra work", subtitle: "More than what was booked" },
  { key: "payment_issue", title: "Payment problem", subtitle: "Cash, card or the amount due" },
  { key: "safety_concern", title: "Safety concern", subtitle: "Anything that makes the job unsafe" },
  { key: "other", title: "Something else", subtitle: "Any other problem on this job" },
];

export default function ReportIssue() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const [category, setCategory] = useState<string | null>(null);
  const [details, setDetails] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send() {
    if (!category) return setError(t("Choose what happened"));
    if (details.trim().length < 3) return setError(t("Describe what happened"));
    setBusy(true);
    setError(null);
    try {
      const ticket = await api<{ id: string }>("/tickets", { body: { bookingId: id, category, description: details.trim() } });
      router.replace(`/ticket/${ticket.id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("Could not send"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen
      edges={["left", "right"]}
      footer={
        <StickyFooter>
          <Button title={t("Send to support")} onPress={send} loading={busy} style={{ flex: 1 }} />
        </StickyFooter>
      }
    >
      <Notice>
        {t("Report it as soon as it happens. If the customer is the reason the job starts late, the lateness penalty is put on hold for support to review.")}
      </Notice>
      <Text variant="label">{t("WHAT HAPPENED?")}</Text>
      {CATEGORIES.map((c) => (
        <OptionCard key={c.key} selected={category === c.key} onPress={() => setCategory(c.key)} title={t(c.title)} subtitle={t(c.subtitle)} />
      ))}
      <Card>
        <Input
          label={t("Details")}
          value={details}
          onChangeText={setDetails}
          placeholder={t("e.g. Rang the bell at 8:05 and called twice, no answer")}
          multiline
          maxLength={2000}
          style={{ minHeight: 110, textAlignVertical: "top" }}
        />
        <ErrorText error={error} />
      </Card>
    </Screen>
  );
}
