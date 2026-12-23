import type { Of } from "@t3tools/shared/a2ui";
import { Image } from "expo-image";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { cn } from "../../lib/cn";

/** Stands in for remote media: nothing is requested before the user presses it. */
function LinkCard(props: {
  readonly symbol: AppSymbolName;
  readonly title: string;
  readonly url: string;
  readonly action: string;
  readonly onPress: () => void;
}) {
  const host = new URL(props.url).host;
  return (
    <Pressable
      className="min-h-16 flex-row items-center gap-3 rounded-2xl border border-border-subtle bg-subtle px-4 py-3 active:opacity-70"
      accessibilityRole="button"
      accessibilityLabel={`${props.action}, ${props.title}, ${host}`}
      onPress={props.onPress}
    >
      <SymbolView name={props.symbol} size={24} tintColorClassName="accent-foreground" />
      <View className="min-w-0 flex-1">
        <Text className="font-t3-medium">{props.title}</Text>
        <Text textRole="footnote" className="text-foreground-secondary">
          {host}
        </Text>
        <Text textRole="footnote" className="text-primary-text">
          {props.action}
        </Text>
      </View>
    </Pressable>
  );
}

const SIZES = {
  icon: "size-10",
  avatar: "size-16 rounded-full",
  smallFeature: "size-28 rounded-2xl",
  mediumFeature: "h-44 w-full rounded-2xl",
  largeFeature: "h-64 w-full rounded-2xl",
  header: "h-48 w-full rounded-2xl",
};

export function AgentImage({ node }: { node: Of<"Image"> }) {
  const gt = useGT();
  const [asked, setAsked] = useState(false);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const title = node.description || gt`Image`;
  if (!asked || status === "error") {
    return (
      <View className="gap-1">
        <LinkCard
          symbol="photo"
          title={title}
          url={node.url}
          action={status === "error" ? gt`Try again` : gt`Load image`}
          onPress={() => {
            setStatus("loading");
            setAsked(true);
          }}
        />
        {status === "error" ? (
          <Text
            textRole="footnote"
            className="text-danger-foreground"
            accessibilityLiveRegion="polite"
          >{gt`Could not load the image.`}</Text>
        ) : null}
      </View>
    );
  }
  return (
    <View className={cn("overflow-hidden bg-subtle", SIZES[node.variant ?? "mediumFeature"])}>
      <Image
        source={{ uri: node.url }}
        style={{ width: "100%", height: "100%" }}
        contentFit={node.fit === "scaleDown" ? "scale-down" : (node.fit ?? "cover")}
        accessible
        accessibilityRole="image"
        accessibilityLabel={title}
        onLoad={() => setStatus("ready")}
        onError={() => setStatus("error")}
      />
      {status === "loading" ? (
        <View
          pointerEvents="none"
          accessibilityLabel={gt`Loading image`}
          className="absolute inset-0 items-center justify-center"
        >
          <AppActivityIndicator colorClassName="accent-foreground-muted" />
        </View>
      ) : null}
    </View>
  );
}

export function AgentMedia({ node }: { node: Of<"Video" | "AudioPlayer"> }) {
  const gt = useGT();
  const [failed, setFailed] = useState(false);
  const video = node.component === "Video";
  return (
    <View className="gap-1">
      <LinkCard
        symbol={video ? "play.fill" : "headphones"}
        title={node.description || (video ? gt`Video` : gt`Audio`)}
        url={node.url}
        action={video ? gt`Open video` : gt`Open audio`}
        onPress={() => {
          setFailed(false);
          void tryOpenExternalUrl(node.url).then((opened) => setFailed(!opened));
        }}
      />
      {failed ? (
        <Text
          textRole="footnote"
          className="text-danger-foreground"
          accessibilityLiveRegion="polite"
        >{gt`Could not open the link.`}</Text>
      ) : null}
    </View>
  );
}
