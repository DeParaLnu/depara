import { Ionicons } from '@expo/vector-icons';
import { useState, type ReactNode } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { api, ApiError } from '../../api';
import { config } from '../../config';
import { reportError } from '../../lib/errors';
import { makeStyles, useColors } from '../theme/useTheme';
import { isPasswordChangeRequired, passwordErrorText, PASSWORD_MIN, validateLogin, validateNewPassword } from './password';
import { useSession } from './session';
import { getOrCreateDeviceId } from './storage';

// F1: запасний вхід паролем, поки немає SSO. Пароль видає адмін; перший (тимчасовий) треба одразу змінити.

function Frame({ title, subtitle, onBack, children }: { title: string; subtitle: string; onBack: () => void; children: ReactNode }) {
  const styles = useStyles();
  const colors = useColors();
  const insets = useSafeAreaInsets();
  return (
    <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView
        style={styles.flex}
        contentContainerStyle={[styles.container, { paddingTop: insets.top + 16, paddingBottom: insets.bottom + 32 }]}
        keyboardShouldPersistTaps="handled"
      >
        <Pressable testID="password-back" accessibilityRole="button" accessibilityLabel="Назад" onPress={onBack} hitSlop={12} style={styles.back}>
          <Ionicons name="chevron-back" size={24} color={colors.primary} />
          <Text style={styles.backText}>Назад</Text>
        </Pressable>
        <Text style={styles.title} accessibilityRole="header">
          {title}
        </Text>
        <Text style={styles.subtitle}>{subtitle}</Text>
        {children}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function Field(props: {
  testID: string;
  label: string;
  value: string;
  onChangeText: (v: string) => void;
  secure?: boolean;
  email?: boolean;
  newPassword?: boolean;
  onSubmitEditing?: () => void;
}) {
  const styles = useStyles();
  const colors = useColors();
  const [hidden, setHidden] = useState(true);
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{props.label}</Text>
      <View style={styles.inputRow}>
        <TextInput
          testID={props.testID}
          accessibilityLabel={props.label}
          value={props.value}
          onChangeText={props.onChangeText}
          onSubmitEditing={props.onSubmitEditing}
          secureTextEntry={props.secure && hidden}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType={props.email ? 'email-address' : 'default'}
          autoComplete={props.email ? 'email' : props.newPassword ? 'new-password' : props.secure ? 'current-password' : 'off'}
          textContentType={props.email ? 'username' : props.newPassword ? 'newPassword' : props.secure ? 'password' : 'none'}
          placeholder={props.email ? 'name.surname@lnu.edu.ua' : undefined}
          placeholderTextColor={colors.textMuted}
          style={styles.input}
        />
        {props.secure ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={hidden ? 'Показати пароль' : 'Сховати пароль'}
            onPress={() => setHidden((h) => !h)}
            hitSlop={8}
            style={styles.eye}
          >
            <Ionicons name={hidden ? 'eye-outline' : 'eye-off-outline'} size={22} color={colors.textMuted} />
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

function Submit({ testID, label, loading, onPress }: { testID: string; label: string; loading: boolean; onPress: () => void }) {
  const styles = useStyles();
  const colors = useColors();
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ busy: loading, disabled: loading }}
      onPress={onPress}
      disabled={loading}
      style={({ pressed }) => [styles.button, pressed && styles.buttonPressed]}
    >
      {loading ? <ActivityIndicator color={colors.surface} /> : <Text style={styles.buttonText}>{label}</Text>}
    </Pressable>
  );
}

function ErrorBox({ text }: { text: string | null }) {
  const styles = useStyles();
  if (!text) return null;
  return (
    <Text testID="password-error" style={styles.error} accessibilityRole="alert" accessibilityLiveRegion="polite">
      {text}
    </Text>
  );
}

export function PasswordLoginScreen({ onBack, onChangeRequired }: { onBack: () => void; onChangeRequired: (changeToken: string, email: string) => void }) {
  const styles = useStyles();
  const setSession = useSession((s) => s.setSession);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    const invalid = validateLogin(email, password);
    if (invalid) return setError(passwordErrorText(invalid));
    setError(null);
    setLoading(true);
    try {
      const result = await api.loginWithPassword(email.trim(), password, await getOrCreateDeviceId());
      if (isPasswordChangeRequired(result)) {
        setPassword('');
        onChangeRequired(result.changeToken, email.trim());
      } else {
        setSession(result);
      }
    } catch (e) {
      reportError('auth', e);
      setError(passwordErrorText(e));
    } finally {
      setLoading(false);
    }
  };

  return (
    <Frame
      title="Вхід з паролем"
      subtitle={'Запасний вхід, поки не працює вхід через Microsoft.\nПароль видає адміністратор застосунку.'}
      onBack={onBack}
    >
      <ErrorBox text={error} />
      <Field testID="password-email" label="Пошта ЛНУ" value={email} onChangeText={setEmail} email />
      <Field testID="password-input" label="Пароль" value={password} onChangeText={setPassword} secure onSubmitEditing={() => void submit()} />
      <Submit testID="password-submit" label="Увійти" loading={loading} onPress={() => void submit()} />
      <Text style={styles.hint}>
        {config.mock
          ? 'Демо-режим: пароль mock-temporary веде на зміну пароля, будь-який інший від 10 символів входить.'
          : 'Немає пароля або забули його? Зверніться до адміністратора: він видасть тимчасовий.'}
      </Text>
    </Frame>
  );
}

export function ChangePasswordScreen({ changeToken, email, onCancel }: { changeToken: string; email: string; onCancel: () => void }) {
  const styles = useStyles();
  const setSession = useSession((s) => s.setSession);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);

  const submit = async () => {
    const invalid = validateNewPassword(password, confirm, email);
    if (invalid) return setError(passwordErrorText(invalid));
    setError(null);
    setLoading(true);
    try {
      setSession(await api.changeTemporaryPassword(changeToken, password, await getOrCreateDeviceId()));
    } catch (e) {
      reportError('auth', e);
      setError(passwordErrorText(e));
      if (e instanceof ApiError && e.code === 'INVALID_CHANGE_TOKEN') setExpired(true);
    } finally {
      setLoading(false);
    }
  };

  return (
    <Frame title="Новий пароль" subtitle="Ви увійшли з тимчасовим паролем. Задайте власний, щоб продовжити." onBack={onCancel}>
      <ErrorBox text={error} />
      {expired ? (
        <Submit testID="password-restart" label="Увійти ще раз" loading={false} onPress={onCancel} />
      ) : (
        <>
          <Field testID="new-password" label="Новий пароль" value={password} onChangeText={setPassword} secure newPassword />
          <Field
            testID="new-password-confirm"
            label="Повторіть пароль"
            value={confirm}
            onChangeText={setConfirm}
            secure
            newPassword
            onSubmitEditing={() => void submit()}
          />
          <Text style={styles.hint}>Щонайменше {PASSWORD_MIN} символів, без вашої пошти. Найкраще кілька слів, які легко запамʼятати.</Text>
          <Submit testID="new-password-submit" label="Зберегти і увійти" loading={loading} onPress={() => void submit()} />
        </>
      )}
    </Frame>
  );
}

const useStyles = makeStyles((colors) =>
  StyleSheet.create({
    flex: { flex: 1, backgroundColor: colors.background },
    container: { paddingHorizontal: 20, gap: 16 },
    back: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', minHeight: 44, marginLeft: -6 },
    backText: { fontSize: 17, color: colors.primary },
    title: { fontSize: 28, lineHeight: 34, fontWeight: '800', color: colors.text },
    subtitle: { fontSize: 16, lineHeight: 22, color: colors.textMuted, marginBottom: 4 },
    field: { gap: 6 },
    label: { fontSize: 12, lineHeight: 16, fontWeight: '700', color: colors.textSecondary, letterSpacing: 0.3 },
    inputRow: {
      flexDirection: 'row',
      alignItems: 'center',
      minHeight: 54,
      borderRadius: 14,
      borderWidth: 1,
      borderColor: colors.border,
      paddingLeft: 14,
    },
    input: { flex: 1, fontSize: 16, color: colors.text, paddingVertical: 12 },
    eye: { width: 48, minHeight: 48, alignItems: 'center', justifyContent: 'center' },
    error: {
      color: colors.surface,
      backgroundColor: colors.error,
      padding: 12,
      borderRadius: 14,
      textAlign: 'center',
      overflow: 'hidden',
    },
    button: {
      minHeight: 54,
      borderRadius: 14,
      backgroundColor: colors.primary,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 16,
      marginTop: 4,
    },
    buttonPressed: { backgroundColor: colors.primaryDark },
    buttonText: { fontSize: 16, fontWeight: '700', color: colors.surface },
    hint: { fontSize: 14, lineHeight: 20, color: colors.textMuted },
  }),
);
