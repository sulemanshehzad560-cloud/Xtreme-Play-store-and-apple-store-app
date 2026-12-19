import { useState } from "react";
import { Alert, Linking, Platform, Text as RNText, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { Button, Card, Divider, ErrorText, InlineLoader, Input, ListItem, Row, Screen, StatusPill, StickyFooter, Text } from "@/components/ui";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { startSharingLocation } from "@/lib/staff-location";
import { aed, SIZE_LABEL, when } from "@/lib/format";
import { maskedCall } from "@/lib/calls";
import { LineIcon } from "@/components/LineIcon";
import { colors, fonts, space } from "@/lib/theme";
import type { Booking, BookingStatus, StaffStatus } from "@/lib/types";
import { useApi } from "@/lib/useApi";
import { t } from "@/lib/i18n";

/** The lead can quote on site once the team is on the way. */
const CAN_QUOTE: BookingStatus[] = ["en_route", "arrived", "in_progress"];

const FLOW: BookingStatus[] = ["assigned", "en_route", "arrived", "in_progress", "completed"];

const NEXT: Partial<Record<BookingStatus, { to: BookingStatus; label: string }>> = {
  assigned: { to: "en_route", label: "Start driving" },
  en_route: { to: "arrived", label: "I've arrived" },
  arrived: { to: "in_progress", label: "Start the job" },
  in_progress: { to: "completed", label: "Mark as completed" },
};

export default function Job() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { data: job, setData, reload } = useApi<Booking>(`/bookings/${id}`);
  const { user } = useAuth();
  const me = useApi<{ status: StaffStatus }>("/staff/me");
  const support = useApi<Support>(`/staff/jobs/${id}/support`);
  const [busy, setBusy] = useState(false);
  const [price, setPrice] = useState("");
  const [note, setNote] = useState("");
  const [quoting, setQuoting] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [collecting, setCollecting] = useState(false);
  if (!job) {
    return (
      <Screen edges={["left", "right"]}>
        <InlineLoader label={t("Loading the job…")} />
      </Screen>
    );
  }

  const next = NEXT[job.status];
  const { lat, lng } = job.address;
  const openMaps = () =>
    Linking.openURL(Platform.OS === "ios" ? `maps://?daddr=${lat},${lng}` : `google.navigation:q=${lat},${lng}`).catch(() =>
      Linking.openURL(`https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`),
    );

  const active = !["completed", "cancelled"].includes(job.status);
  const offDuty = me.data?.status === "off_duty" && active;

  /** Puts the staff member on duty and starts location sharing, so the customer can follow them. */
  async function goOnDuty(): Promise<boolean> {
    if (!(await startSharingLocation())) {
      Alert.alert(t("Location needed"), t("Allow location “Always” so the customer can see you arriving. You can change this in Settings."));
      return false;
    }
    try {
      me.setData(await api<{ status: StaffStatus }>("/staff/me/status", { method: "PUT", body: { status: "available" } }));
      return true;
    } catch (e) {
      Alert.alert(t("Could not go on duty"), e instanceof Error ? e.message : "");
      return false;
    }
  }

  // Navigating without starting the trip leaves the customer with no map, so starting the trip comes first.
  function navigate() {
    if (job!.status === "assigned") {
      return Alert.alert(t("Start the trip first"), t("The customer is told you're on the way and can follow you live on the map."), [
        { text: t("Cancel"), style: "cancel" },
        { text: t("Start trip & navigate"), onPress: async () => (await advance()) && openMaps() },
      ]);
    }
    if (offDuty) {
      return Alert.alert(t("You're off duty"), t("Go on duty so the customer can see you on the map."), [
        { text: t("Cancel"), style: "cancel" },
        { text: t("Go on duty & navigate"), onPress: async () => (await goOnDuty()) && openMaps() },
      ]);
    }
    openMaps();
  }

  const isLead = job.team.some((m) => m.id === user?.id && m.isLead);
  const unpaid = job.paymentStatus === "unpaid" || job.paymentStatus === "pending";
  const showQuote = isLead && unpaid && CAN_QUOTE.includes(job.status) && (job.pricing === "inspection" || job.priceAed == null);
  const needsQuote = job.priceAed == null;

  async function sendQuote() {
    const amount = Number(price.replace(/[^0-9]/g, ""));
    if (!amount) return setQuoteError(t("Enter the price in AED"));
    setQuoting(true);
    setQuoteError(null);
    try {
      setData(await api<Booking>(`/staff/jobs/${job!.id}/quote`, { body: { priceAed: amount, ...(note.trim() ? { note: note.trim() } : {}) } }));
      setPrice("");
      setNote("");
      Alert.alert(t("Quote sent"), t("The customer can now see AED {0} and pay in the app.", { 0: amount }));
    } catch (e) {
      setQuoteError(e instanceof Error ? e.message : t("Could not send the quote"));
    } finally {
      setQuoting(false);
    }
  }

  const cashDue = job.paymentStatus === "deposit_paid" ? (job.cashDueAed ?? 0) : 0;

  /** Records the cash the customer handed over, after the team confirms the amount. */
  function confirmCash(after?: () => void) {
    Alert.alert(t("Cash collected?"), t("Confirm you received {0} in cash from the customer. It shows in My account until you hand it to the Xtreme office.", { 0: aed(cashDue) }), [
      { text: t("Not yet"), style: "cancel" },
      {
        text: t("Yes, collected"),
        onPress: async () => {
          setCollecting(true);
          try {
            await api(`/bookings/${job!.id}/cash-collected`, { body: {} });
            await reload();
            after?.();
          } catch (e) {
            Alert.alert(t("Could not update"), e instanceof Error ? e.message : "");
          } finally {
            setCollecting(false);
          }
        },
      },
    ]);
  }

  async function advance(): Promise<boolean> {
    if (!next) return false;
    // Cash bookings: the cash is collected before the job is closed.
    if (next.to === "completed" && cashDue > 0) {
      confirmCash(() => void advanceNow());
      return false;
    }
    return advanceNow();
  }

  async function advanceNow(): Promise<boolean> {
    if (!next) return false;
    setBusy(true);
    try {
      // The customer follows the team on the map, so setting off starts location sharing (and puts you on duty).
      if (next.to === "en_route" && !(await startSharingLocation())) {
        Alert.alert(t("Location needed"), t("Allow location “Always” so the customer can see you arriving. You can change this in Settings."));
        return false;
      }
      setData(await api<Booking>(`/staff/jobs/${job!.id}/status`, { body: { status: next.to } }));
      if (next.to === "en_route") void me.reload();
      if (next.to === "in_progress") void support.reload();
      return true;
    } catch (e) {
      Alert.alert(t("Could not update"), e instanceof Error ? e.message : "");
      return false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen
      edges={["left", "right"]}
      footer={
        next ? (
          <StickyFooter>
            <Button title={t(next.label)} onPress={advance} loading={busy} disabled={next.to === "completed" && needsQuote} style={{ flex: 1 }} />
          </StickyFooter>
        ) : undefined
      }
    >
      {offDuty ? (
        <Card tone="gold">
          <Text variant="label">{t("YOU'RE OFF DUTY")}</Text>
          <Text variant="small">{t("The customer can't see you on the map. Go on duty before you set off so they can follow you arriving.")}</Text>
          <Button title={t("Go on duty")} onPress={goOnDuty} />
        </Card>
      ) : null}
      <Card tone="ink">
        <Row style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
          <View style={{ flex: 1, gap: 2 }}>
            <RNText style={{ color: colors.goldBright, fontFamily: fonts.bold, fontSize: 12, letterSpacing: 1 }}>{job.reference}</RNText>
            <RNText style={{ color: "#fff", fontFamily: fonts.extrabold, fontSize: 22 }}>{t(job.service.name)}</RNText>
            <RNText style={{ color: "#CFC8BA", fontFamily: fonts.medium, fontSize: 13 }}>{when(job.scheduledAt)}</RNText>
          </View>
          <StatusPill status={job.status} />
        </Row>
        <Row style={{ gap: 4 }}>
          {FLOW.map((st, i) => (
            <View key={st} style={{ flex: 1, height: 5, borderRadius: 3, backgroundColor: i <= FLOW.indexOf(job.status) ? colors.goldBright : "#3A3326" }} />
          ))}
        </Row>
        <RNText style={{ color: "#A79E8D", fontFamily: fonts.medium, fontSize: 12 }}>
          {t(job.property.type[0]!.toUpperCase() + job.property.type.slice(1))} · {SIZE_LABEL[job.property.size] ?? job.property.size}
          {job.team.length > 1 ? t(" · team of {0}", { 0: job.team.length }) : ""}
        </RNText>
      </Card>
      {support.data ? <StartWindow job={job} support={support.data} /> : null}
      <Card>
        <Text variant="label">{t("CUSTOMER")}</Text>
        <Text style={{ fontFamily: fonts.bold, fontSize: 17 }}>{job.customer?.fullName ?? t("Customer")}</Text>
        <Row style={{ gap: space(2) }}>
          {job.customer?.phone ? (
            <Button title={t("Call")} icon={<LineIcon name="call" size={18} />} variant="secondary" size="sm" style={{ flex: 1 }} onPress={() => Linking.openURL(`tel:${job.customer!.phone}`)} />
          ) : (
            // Suppliers: the customer's number is hidden; calls go through Xtreme's masked number.
            <Button title={t("Call")} icon={<LineIcon name="call" size={18} />} variant="secondary" size="sm" style={{ flex: 1 }} onPress={() => void maskedCall(job.id)} />
          )}
          <Button title={t("Message")} icon={<LineIcon name="chat" size={18} />} variant="secondary" size="sm" style={{ flex: 1 }} onPress={() => router.push(`/chat/${job.id}`)} />
        </Row>
        {job.customer ? <Text variant="small">{t("The customer's number is private. Call and message them in the app. Calls are recorded for training and quality purposes.")}</Text> : null}
      </Card>
      <Card>
        <Text variant="label">{t("ADDRESS")}</Text>
        <Row style={{ alignItems: "flex-start", gap: space(2) }}>
          <LineIcon name="pin" size={20} color={colors.gold} />
          <Text style={{ fontFamily: fonts.semibold, flex: 1 }}>{[job.address.unit, job.address.building, job.address.area && t(job.address.area)].filter(Boolean).join(", ")}</Text>
        </Row>
        {job.notes ? <Text variant="small">{t("Notes:")}{" "}{job.notes}</Text> : null}
        <Button title={t("Navigate")} icon={<LineIcon name="globe" size={18} />} variant="secondary" size="sm" onPress={navigate} />
      </Card>
      {showQuote ? (
        <Card tone="gold">
          <Text variant="label">{needsQuote ? t("QUOTE THE PRICE") : t("UPDATE THE QUOTE")}</Text>
          <Text variant="small">
            {needsQuote
              ? t("Inspect the job, agree the price with the customer and send it. They get it at once in the app and can pay securely online.")
              : t("Current quote: {0}. Change it only if the customer agreed to a new price.", { 0: aed(job.priceAed) })}
          </Text>
          <Input label={t("Price (AED)")} value={price} onChangeText={setPrice} keyboardType="number-pad" placeholder="e.g. 250" />
          <Input label={t("What it covers (optional)")} value={note} onChangeText={setNote} placeholder={t("e.g. 3-seater sofa and 2 chairs")} maxLength={200} />
          <ErrorText error={quoteError} />
          <Button title={needsQuote ? t("Send quote to customer") : t("Send new quote")} onPress={sendQuote} loading={quoting} />
        </Card>
      ) : null}
      <Card>
        <Text variant="label">{t("PAYMENT")}</Text>
        <Divider />
        <Text style={{ fontFamily: fonts.semibold }}>
          {job.paymentStatus === "included"
            ? t("Included in the customer's subscription")
            : job.paymentStatus === "deposit_paid"
            ? t("Deposit paid in the app · collect {0} in cash", { 0: aed(cashDue) })
            : job.paymentStatus === "paid"
            ? t("Paid in the app · {0}", { 0: aed(job.priceAed) })
            : job.priceAed == null
              ? t("Price to be quoted on site")
              : t("{0} · customer pays securely in the app", { 0: aed(job.priceAed) })}
        </Text>
        {needsQuote && next?.to === "completed" ? <Text variant="small">{t("Send the quote before marking the job completed.")}</Text> : null}
        {cashDue > 0 ? (
          <>
            <View style={{ backgroundColor: colors.goldSoft, borderRadius: 14, padding: space(3), alignItems: "center", gap: space(1) }}>
              <Text variant="small">{t("COLLECT IN CASH")}</Text>
              <Text style={{ fontFamily: fonts.extrabold, fontSize: 30, color: colors.text }}>{aed(cashDue)}</Text>
            </View>
            <Button title={t("Cash collected")} variant="gold" onPress={() => confirmCash()} loading={collecting} />
          </>
        ) : null}
      </Card>
      <Card>
        <Text variant="label">{t("PROBLEM ON THIS JOB?")}</Text>
        <Text variant="small">{t("Tell the support team straight away, for example if the customer isn't home or you can't get into the building.")}</Text>
        {support.data?.tickets.map((tk) => (
          <ListItem
            key={tk.id}
            icon="⚑"
            title={`${tk.reference} · ${t(tk.categoryLabel)}`}
            subtitle={t(TICKET_STATUS[tk.status])}
            onPress={() => router.push(`/ticket/${tk.id}`)}
          />
        ))}
        <Button title={t("Report an issue")} variant="secondary" icon={<LineIcon name="chat" size={18} />} onPress={() => router.push(`/issue/${job.id}`)} />
      </Card>
      <View />
    </Screen>
  );
}

interface Support {
  graceMinutes: number;
  startBy: string;
  latePenaltyAed: number;
  penalties: { id: string; minutesLate: number; amountAed: number; status: "applied" | "under_review" | "waived"; note: string | null }[];
  tickets: { id: string; reference: string; categoryLabel: string; status: keyof typeof TICKET_STATUS }[];
}

const TICKET_STATUS = { open: "Sent to support", in_progress: "Support is on it", resolved: "Resolved", closed: "Closed" } as const;
const PENALTY_STATUS = { applied: "Lateness penalty", under_review: "Penalty on hold: support is reviewing", waived: "Penalty waived" } as const;

const clock = (iso: string) => new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Dubai" }).format(new Date(iso));

/** When the job has to start by, and any lateness penalty it brought. */
function StartWindow({ job, support }: { job: Booking; support: Support }) {
  const waiting = ["assigned", "en_route", "arrived"].includes(job.status);
  const late = waiting && Date.now() > new Date(support.startBy).getTime();
  if (!waiting && support.penalties.length === 0) return null;
  return (
    <Card tone={late ? "plain" : "gold"} style={late ? { borderWidth: 2, borderColor: colors.danger } : undefined}>
      {waiting ? (
        <>
          <Text variant="label" style={late ? { color: colors.danger } : undefined}>{late ? t("LATE: START THE JOB NOW") : t("START WINDOW")}</Text>
          <Text style={{ fontFamily: fonts.bold, fontSize: 17 }}>{t("Start the job by {0}", { 0: clock(support.startBy) })}</Text>
          <Text variant="small">
            {t("You have {0} minutes from the booked time to tap \"Start the job\". Starting later means a penalty of AED {1} for each team member.", {
              0: support.graceMinutes,
              1: support.latePenaltyAed,
            })}{" "}
            {t("If the customer is the reason for the delay, report it below first.")}
          </Text>
        </>
      ) : null}
      {support.penalties.map((p) => (
        <View key={p.id} style={{ backgroundColor: p.status === "applied" ? colors.dangerSoft : colors.surfaceAlt, borderRadius: 12, padding: space(3), gap: 2 }}>
          <Text style={{ fontFamily: fonts.bold, color: p.status === "applied" ? colors.danger : colors.text }}>{t(PENALTY_STATUS[p.status])}</Text>
          <Text variant="small">{t("Started {0} min late · AED {1}", { 0: p.minutesLate, 1: p.amountAed })}</Text>
          {p.note ? <Text variant="small">{p.note}</Text> : null}
        </View>
      ))}
    </Card>
  );
}
