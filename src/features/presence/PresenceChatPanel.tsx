import { useMemo, type ComponentProps } from "react";
import { BookEventLine } from "../../lib/events";
import { ChatPanel } from "../chat/ChatPanel";
import { createChatTransport } from "../chat/chat-api";
import { usePresenceDraft } from "./PresenceProvider";

type Props = Omit<ComponentProps<typeof ChatPanel>, "draft" | "onDraftChange">;

function ScopedPresenceChatPanel({ bookId, lineId, transport, ...props }: Props) {
  const [draft, updateDraft] = usePresenceDraft(bookId, lineId);
  const baseTransport = useMemo(() => transport ?? createChatTransport(bookId), [bookId, transport]);
  const trackedTransport = useMemo<typeof baseTransport>(() => ({
    ...baseTransport,
    async send(input) {
      const result = await baseTransport.send(input);
      if (result.message.lineId === lineId && result.userMessage.lineId === lineId) {
        updateDraft((current) => current.trim() === input.text ? "" : current);
      }
      return result;
    },
  }), [baseTransport, lineId, updateDraft]);

  return (
    <div className="presence-chat">
      <BookEventLine bookId={bookId} lineId={lineId}>
        <ChatPanel
          {...props}
          bookId={bookId}
          lineId={lineId}
          transport={trackedTransport}
          draft={draft}
          onDraftChange={updateDraft}
        />
      </BookEventLine>
    </div>
  );
}

export function PresenceChatPanel(props: Props) {
  return <ScopedPresenceChatPanel key={`${props.bookId}:${props.lineId}`} {...props} />;
}
