import Ionicons from '@expo/vector-icons/Ionicons';
import { Tabs } from 'expo-router';
import type { ColorValue } from 'react-native';
import { useI18n } from '@/lib/i18n';
import { useColors } from '@/lib/theme';

export default function TabLayout() {
  const { t } = useI18n();
  const c = useColors();
  const icon = (name: keyof typeof Ionicons.glyphMap) => ({ color, size }: { color: ColorValue; size: number }) => <Ionicons name={name} color={color as string} size={size} />;
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: c.primary,
        tabBarInactiveTintColor: c.muted,
        tabBarStyle: { backgroundColor: c.surface, borderTopColor: c.border },
      }}
    >
      <Tabs.Screen name="index" options={{ title: t('nav.home'), tabBarIcon: icon('home-outline') }} />
      <Tabs.Screen name="history" options={{ title: t('nav.history'), tabBarIcon: icon('calendar-outline') }} />
      <Tabs.Screen name="help" options={{ title: t('nav.help'), tabBarIcon: icon('help-buoy-outline') }} />
      <Tabs.Screen name="account" options={{ title: t('nav.account'), tabBarIcon: icon('person-outline') }} />
    </Tabs>
  );
}
