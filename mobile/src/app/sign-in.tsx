import { useEffect, useState } from 'react';
import { BackHandler } from 'react-native';
import { config } from '../config';
import { LoginScreen } from '../features/auth/LoginScreen';
import { ChangePasswordScreen, PasswordLoginScreen } from '../features/auth/PasswordScreens';
import { WelcomeScreen } from '../features/auth/WelcomeScreen';

// Привітання (макет 03), потім вхід (F1): Microsoft або запасний вхід паролем з обовʼязковою зміною тимчасового.
// E2E-збірка одразу відкриває вхід: сценарії починаються з кнопки входу. Токен зміни пароля живе лише в памʼяті
// цього екрана: після виходу з нього треба увійти тимчасовим паролем знову.
type Step = { name: 'welcome' } | { name: 'login' } | { name: 'password' } | { name: 'change'; changeToken: string; email: string };

export default function SignInRoute() {
  const [step, setStep] = useState<Step>(config.e2e ? { name: 'login' } : { name: 'welcome' });

  // Android «Назад» повертає на крок назад (зміна пароля → пароль → вхід → привітання), а не закриває застосунок
  useEffect(() => {
    const previous: Step | null =
      step.name === 'change'
        ? { name: 'password' }
        : step.name === 'password'
          ? { name: 'login' }
          : step.name === 'login' && !config.e2e
            ? { name: 'welcome' }
            : null;
    if (!previous) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      setStep(previous);
      return true;
    });
    return () => sub.remove();
  }, [step]);

  switch (step.name) {
    case 'welcome':
      return <WelcomeScreen onStart={() => setStep({ name: 'login' })} />;
    case 'login':
      return <LoginScreen onPassword={() => setStep({ name: 'password' })} />;
    case 'password':
      return (
        <PasswordLoginScreen
          onBack={() => setStep({ name: 'login' })}
          onChangeRequired={(changeToken, email) => setStep({ name: 'change', changeToken, email })}
        />
      );
    case 'change':
      return <ChangePasswordScreen changeToken={step.changeToken} email={step.email} onCancel={() => setStep({ name: 'password' })} />;
  }
}
