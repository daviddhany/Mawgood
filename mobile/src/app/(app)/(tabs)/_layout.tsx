import Ionicons from '@expo/vector-icons/Ionicons';
import { Tabs } from 'expo-router';
import type { ColorValue } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useI18n } from '@/lib/i18n';
import { shadow, useColors } from '@/lib/theme';

// Home stays the opening tab even when the order is mirrored for Arabic.
export const unstable_settings = { initialRouteName: 'index' };

export default function TabLayout() {
  const { t, rtl } = useI18n();
  const c = useColors();
  // Android draws edge to edge: leave room for the system home/back buttons under the tabs.
  const insets = useSafeAreaInsets();
  const icon =
    (on: keyof typeof Ionicons.glyphMap, off: keyof typeof Ionicons.glyphMap) =>
    ({ color, size, focused }: { color: ColorValue; size: number; focused: boolean }) => <Ionicons name={focused ? on : off} color={color as string} size={size} />;
  const screens = [
    <Tabs.Screen key="index" name="index" options={{ title: t('nav.home'), tabBarIcon: icon('home', 'home-outline') }} />,
    <Tabs.Screen key="history" name="history" options={{ title: t('nav.history'), tabBarIcon: icon('calendar', 'calendar-outline') }} />,
    <Tabs.Screen key="profile" name="profile" options={{ title: t('mobile.profile'), tabBarIcon: icon('person-circle', 'person-circle-outline') }} />,
  ];
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: c.primary,
        tabBarInactiveTintColor: c.muted,
        tabBarLabelStyle: { fontSize: 12, fontWeight: '600' },
        tabBarStyle: { backgroundColor: c.surface, borderTopWidth: 0, height: 64 + insets.bottom, paddingTop: 8, paddingBottom: Math.max(insets.bottom, 8), ...shadow },
      }}
    >
      {/* Arabic reads right to left, so Home sits on the right. */}
      {rtl ? screens.reverse() : screens}
    </Tabs>
  );
}
