import type { ActiveTurnComposerAction } from "@t3tools/client-runtime/state/composer-dispatch";
import { msg, useGT, useMessages } from "gt-react-native";

import { ComposerActionButton } from "../../components/ComposerToolbar";
import { Menu } from "../../components/ui/Menu";
import { composerSendActionIcon, type ComposerSendPresentation } from "./composerSendPresentation";
import { sendLaterChoice, sendLaterMenuActions } from "./SendLater";

export const FOLLOW_UP_ACTION_LABEL = {
  queue: msg({ context: "verb, send after the current turn" })`Queue`,
  steer: msg("Steer now"),
  restart: msg("Restart turn"),
} as const;

const FOLLOW_UP_ACTION_SUBTITLE = {
  queue: msg("Run after the current turn"),
  steer: msg("Interrupt what the agent is doing"),
  restart: msg("Start the turn over with this message"),
} as const;

/** Send, with the other way to send beside it while a turn runs. Holding it opens every choice. */
export function SendActionButton(props: {
  readonly size?: "regular" | "large";
  readonly accessibilityLabel: string;
  readonly presentation: ComposerSendPresentation;
  readonly disabled: boolean;
  readonly onSend: (followUp?: ActiveTurnComposerAction) => void;
  /** Absent where the message cannot wait on the server for a chosen time. */
  readonly onSendLater?: ((choice: { readonly runAt: string } | "pick") => void) | undefined;
}) {
  const { presentation, onSendLater } = props;
  const gt = useGT();
  const m = useMessages();
  const button = (
    <ComposerActionButton
      accessibilityLabel={props.accessibilityLabel}
      size={props.size}
      icon={presentation.icon}
      variant="primary"
      disabled={props.disabled}
      onPress={() => props.onSend()}
    />
  );
  const followUps =
    presentation.offersFollowUpChoice && presentation.action !== null
      ? [presentation.action, presentation.alternate].filter(
          (action): action is ActiveTurnComposerAction => action !== null,
        )
      : [];
  if (props.disabled || (followUps.length === 0 && !onSendLater)) return button;
  const later = onSendLater ? sendLaterMenuActions(m) : [];
  const { alternate } = presentation;
  return (
    <>
      {followUps.length > 0 && alternate !== null ? (
        <ComposerActionButton
          accessibilityLabel={m(FOLLOW_UP_ACTION_LABEL[alternate])}
          size={props.size}
          icon={composerSendActionIcon(alternate)}
          variant="secondary"
          onPress={() => props.onSend(alternate)}
        />
      ) : null}
      <Menu
        accessibilityLabel={gt`Choose how to send this message`}
        shouldOpenOnLongPress
        actions={[
          ...followUps.map((action) => ({
            id: action,
            title: m(FOLLOW_UP_ACTION_LABEL[action]),
            subtitle: m(FOLLOW_UP_ACTION_SUBTITLE[action]),
            state: action === presentation.action ? ("on" as const) : ("off" as const),
          })),
          ...(followUps.length > 0 && later.length > 0
            ? [{ id: "later", title: gt`Send later`, subactions: later }]
            : later),
        ]}
        onPressAction={({ nativeEvent }) => {
          const choice = sendLaterChoice(nativeEvent.event);
          if (choice !== null) onSendLater?.(choice);
          else props.onSend(nativeEvent.event as ActiveTurnComposerAction);
        }}
      >
        {button}
      </Menu>
    </>
  );
}
