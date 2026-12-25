import { useCallback, useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Modal, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import Animated, { useAnimatedStyle, useSharedValue, withTiming, type SharedValue } from 'react-native-reanimated';
import Svg, { Polygon } from 'react-native-svg';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { Button, Card, T } from '@/components/ui';
import { colors, space } from '@/constants/theme';
import { getAiSettings, setAiSettings, type AiSettings } from '@/lib/ai';
import { startCall, type Call, type CallEnd, type CallLine } from '@/lib/call';

/** A live voice call, full screen. What was said goes back to the chat when it ends. */
export function CallScreen({ state, onClose }: { state: string | undefined; onClose: (lines: CallLine[], end: CallEnd) => void }) {
  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [live, setLive] = useState(false);
  const [end, setEnd] = useState<CallEnd | null>(null);
  const [lines, setLines] = useState<CallLine[]>([]);
  const [who, setWho] = useState<'me' | 'haunts'>('haunts');
  const [muted, setMuted] = useState(false);
  const level = useSharedValue(0);
  const call = useRef<Call | null>(null);
  const said = useRef<CallLine[]>([]);
  const scroll = useRef<ScrollView>(null);

  const dial = useCallback(() => {
    call.current ??= startCall(state, {
      onLive: () => {
        setLive(true);
        AccessibilityInfo.announceForAccessibility('Call connected');
      },
      onLines: (next) => {
        said.current = next;
        setLines(next);
      },
      onLevel: (speaker, v) => {
        setWho(speaker);
        level.set(withTiming(v, { duration: 120 }));
      },
      onEnd: (e) => (e.reason ? setEnd(e) : onClose(said.current, e)),
    });
  }, [state, onClose, level]);

  useEffect(() => {
    void getAiSettings().then((s) => {
      setSettings(s);
      if (s.callExplained && s.memoryConsent !== null) dial();
    });
    // Only on opening: the call itself changes nothing here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => () => call.current?.hangUp(), []);

  const agree = async (memoryConsent: boolean) => {
    setSettings(await setAiSettings({ callExplained: true, memoryConsent }));
    dial();
  };
  const hangUp = () => {
    if (end) onClose(said.current, end);
    else if (call.current) call.current.hangUp();
    else onClose([], { reason: null, state: null });
  };
  const toggleMute = () => {
    call.current?.mute(!muted);
    setMuted(!muted);
  };

  const intro = settings !== null && !(settings.callExplained && settings.memoryConsent !== null);
  const status = end ? 'Call ended' : !live ? 'Connecting…' : muted ? 'You are muted' : who === 'haunts' ? 'Haunts' : 'Listening';

  return (
    <Modal animationType="slide" onRequestClose={hangUp}>
      <SafeAreaProvider>
        <SafeAreaView style={styles.screen}>
          {intro ? (
            <View style={styles.intro}>
              <T variant="title">Talk to Haunts</T>
              <T muted>A live call. Speak normally, and interrupt whenever you like.</T>
              <Card style={{ gap: space.md }}>
                <T variant="heading">Your voice</T>
                <T muted>During a call your voice goes through our server to Deepgram, which turns it into text and speaks the answers. We do not record calls. What was said is kept in the chat on this phone.</T>
                <T variant="heading">Your memory</T>
                <T muted>If you ask about places you have been, this phone can answer with a short summary, never your timeline. You can change this in Me.</T>
              </Card>
              {settings.memoryConsent === null ? (
                <>
                  <Button title="Call and allow memory" onPress={() => void agree(true)} />
                  <Button title="Call without memory" variant="secondary" onPress={() => void agree(false)} />
                </>
              ) : (
                <Button title="Start the call" onPress={() => void agree(settings.memoryConsent === true)} />
              )}
              <Button title="Not now" variant="ghost" onPress={hangUp} />
            </View>
          ) : (
            <>
              <View style={styles.stage}>
                <Blocks level={level} color={who === 'haunts' ? colors.accent : colors.text} on={live && !end && !(muted && who === 'me')} />
                <T variant="heading" accessibilityLiveRegion="polite">{status}</T>
              </View>
              <ScrollView ref={scroll} style={{ flex: 1 }} contentContainerStyle={styles.lines} onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: true })}>
                {lines.map((l, i) => (
                  <T key={i} variant={i === lines.length - 1 ? 'heading' : 'body'} muted={l.role === 'user'} style={{ textAlign: 'center' }}>{l.text}</T>
                ))}
                {end ? <T style={{ textAlign: 'center', color: colors.danger }}>{end.reason}</T> : null}
              </ScrollView>
              <View style={styles.controls}>
                {end ? (
                  <Button title="Back to chat" onPress={hangUp} style={{ flex: 1 }} />
                ) : (
                  <>
                    <Round icon={muted ? 'mic-off' : 'mic'} label={muted ? 'Unmute' : 'Mute'} onPress={toggleMute} color={muted ? colors.text : colors.surfaceRaised} iconColor={muted ? colors.bg : colors.text} />
                    <Round icon="call" label="End call" onPress={hangUp} color={colors.danger} iconColor={colors.text} rotate />
                  </>
                )}
              </View>
            </>
          )}
        </SafeAreaView>
      </SafeAreaProvider>
    </Modal>
  );
}

const SIZE = 260;
const R = 38;
const hexagon = (cx: number, cy: number, r: number) =>
  Array.from({ length: 6 }, (_, i) => `${cx + r * Math.sin((i * Math.PI) / 3)},${cy + r * Math.cos((i * Math.PI) / 3)}`).join(' ');
const RING = Array.from({ length: 6 }, (_, i) => {
  const a = (i * Math.PI) / 3 + Math.PI / 6;
  return hexagon(SIZE / 2 + R * 1.86 * Math.sin(a), SIZE / 2 + R * 1.86 * Math.cos(a), R);
});

/** Map blocks that light up with the voice, like the city does when you walk. */
function Blocks({ level, color, on }: { level: SharedValue<number>; color: string; on: boolean }) {
  const ring = useAnimatedStyle(() => ({ opacity: on ? 0.08 + level.get() * 0.9 : 0.08 }));
  const centre = useAnimatedStyle(() => ({ opacity: on ? 0.55 + level.get() * 0.45 : 0.25 }));
  return (
    <View style={{ width: SIZE, height: SIZE }} accessible={false} importantForAccessibility="no-hide-descendants">
      <Animated.View style={[StyleSheet.absoluteFill, ring]}>
        <Svg width={SIZE} height={SIZE}>{RING.map((p) => <Polygon key={p} points={p} fill={color} />)}</Svg>
      </Animated.View>
      <Animated.View style={[StyleSheet.absoluteFill, centre]}>
        <Svg width={SIZE} height={SIZE}><Polygon points={hexagon(SIZE / 2, SIZE / 2, R)} fill={color} /></Svg>
      </Animated.View>
    </View>
  );
}

function Round({ icon, label, onPress, color, iconColor, rotate }: { icon: 'mic' | 'mic-off' | 'call'; label: string; onPress: () => void; color: string; iconColor: string; rotate?: boolean }) {
  return (
    <View style={{ alignItems: 'center', gap: space.sm }}>
      <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} style={({ pressed }) => [styles.round, { backgroundColor: color, opacity: pressed ? 0.75 : 1 }]}>
        <Ionicons name={icon} size={30} color={iconColor} style={rotate ? { transform: [{ rotate: '135deg' }] } : undefined} />
      </Pressable>
      <T variant="small" muted>{label}</T>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  intro: { flex: 1, justifyContent: 'center', padding: space.xl, gap: space.lg },
  stage: { alignItems: 'center', paddingTop: space.xxl, gap: space.md },
  lines: { flexGrow: 1, justifyContent: 'flex-end', padding: space.xl, gap: space.md },
  controls: { flexDirection: 'row', justifyContent: 'center', gap: space.xxl * 2, padding: space.xl },
  round: { width: 72, height: 72, borderRadius: 36, alignItems: 'center', justifyContent: 'center' },
});
