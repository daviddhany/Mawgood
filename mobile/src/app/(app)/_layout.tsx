import { Stack } from 'expo-router';
import { useColors } from '@/lib/theme';

export default function AppLayout() {
  const c = useColors();
  return (
    <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: c.bg } }}>
      <Stack.Screen name="(tabs)" />
      {/* The scan flow takes the whole screen and can't be swiped away mid-capture. */}
      <Stack.Screen name="scan" options={{ presentation: 'fullScreenModal', gestureEnabled: false }} />
      <Stack.Screen name="privacy" options={{ presentation: 'modal' }} />
      <Stack.Screen name="help" options={{ presentation: 'modal' }} />
    </Stack>
  );
}
