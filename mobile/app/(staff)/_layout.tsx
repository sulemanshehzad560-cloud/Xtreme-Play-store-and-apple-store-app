import { Stack } from "expo-router";
import { colors, fonts } from "@/lib/theme";
import { t } from "@/lib/i18n";

export default function StaffLayout() {
  return (
    <Stack
      screenOptions={{
        headerStyle: { backgroundColor: colors.bg },
        headerTintColor: colors.text,
        headerTitleStyle: { color: colors.text, fontFamily: fonts.bold, fontSize: 17 },
        headerShadowVisible: false,
        headerBackButtonDisplayMode: "minimal",
        contentStyle: { backgroundColor: colors.bg },
      }}
    >
      <Stack.Screen name="index" options={{ headerShown: false }} />
      <Stack.Screen name="job/[id]" options={{ title: t("Job") }} />
      <Stack.Screen name="chat/[id]" options={{ title: t("Messages") }} />
      <Stack.Screen name="issue/[id]" options={{ title: t("Report an issue") }} />
      <Stack.Screen name="ticket/[id]" options={{ title: t("Ticket") }} />
      <Stack.Screen name="account" options={{ title: t("My account") }} />
    </Stack>
  );
}
