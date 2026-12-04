/** The few texts the shell shows itself (the close question, the update confirmation). Everything else is the website's, in its own language. */
export interface ShellStrings {
  closeTitle: string;
  closeDetail: string;
  exit: string;
  background: string;
  cancel: string;
  remember: string;
  restartBusyTitle: string;
  restartBusyDetail: string;
  restart: string;
  later: string;
  updating: string;
}

const en: ShellStrings = {
  closeTitle: 'Close OS_Planner?',
  closeDetail:
    'Exit stops the app. Keeping it running in the background leaves an icon in the notification area, and your notifications and calls stay connected.',
  exit: 'Exit',
  background: 'Keep running in the background',
  cancel: 'Cancel',
  remember: 'Remember my choice',
  restartBusyTitle: 'Restart to update?',
  restartBusyDetail:
    'A call, an open dialog or unsaved work is in progress. Restarting now would interrupt it.',
  restart: 'Restart now',
  later: 'Later',
  updating: 'Updating…',
};

const pt: ShellStrings = {
  closeTitle: 'Fechar o OS_Planner?',
  closeDetail:
    'Sair termina a aplicação. Se a deixar a correr em segundo plano, fica um ícone na área de notificação e as notificações e chamadas continuam ligadas.',
  exit: 'Sair',
  background: 'Manter em segundo plano',
  cancel: 'Cancelar',
  remember: 'Lembrar a minha escolha',
  restartBusyTitle: 'Reiniciar para atualizar?',
  restartBusyDetail:
    'Está em curso uma chamada, uma janela aberta ou trabalho por guardar. Reiniciar agora interrompe-o.',
  restart: 'Reiniciar agora',
  later: 'Mais tarde',
  updating: 'A atualizar…',
};

/** English unless the system language is Portuguese. */
export const shellStrings = (locale: string): ShellStrings => (/^pt\b/i.test(locale) ? pt : en);
