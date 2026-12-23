import { useState } from "react";
import { useGT } from "gt-react";
import { ImageIcon, MusicIcon, VideoIcon } from "lucide-react";
import type { Of } from "@t3tools/shared/a2ui";
import { Button } from "../ui/button";
import { ensureLocalApi } from "~/localApi";
import { cn } from "~/lib/utils";

const sizes: Record<NonNullable<Of<"Image">["variant"]>, string> = {
  icon: "size-6",
  avatar: "size-12 rounded-full",
  smallFeature: "size-24 rounded-md",
  mediumFeature: "h-40 w-full rounded-lg",
  largeFeature: "h-72 w-full rounded-lg",
  header: "h-40 w-full rounded-lg",
};
const fits: Record<NonNullable<Of<"Image">["fit"]>, string> = {
  contain: "object-contain",
  cover: "object-cover",
  fill: "object-fill",
  none: "object-none",
  scaleDown: "object-scale-down",
};

/**
 * Nothing here is requested until the user presses: an agent misled by a web page
 * could otherwise leak data through an address.
 */
export function AgentFormMedia({ node }: { node: Of<"Image" | "Video" | "AudioPlayer"> }) {
  const gt = useGT();
  const [shown, show] = useState(false);
  const [failed, fail] = useState(false);
  const [Icon, name, action] =
    node.component === "Image"
      ? [ImageIcon, gt`Image`, gt`Load image`]
      : node.component === "Video"
        ? [VideoIcon, gt`Video`, gt`Play video`]
        : [MusicIcon, gt`Audio`, gt`Play audio`];
  const description = node.description || name;
  const host = new URL(node.url).host;

  if (failed)
    return (
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border p-3 text-sm">
        <p className="min-w-0 flex-1 text-muted-foreground wrap-anywhere" role="alert">
          {gt`Could not load ${{ description }} from ${{ host }}`}
        </p>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void ensureLocalApi().shell.openExternal(node.url)}
        >
          {gt`Open in browser`}
        </Button>
      </div>
    );

  if (!shown)
    return (
      <div className="flex w-full min-w-0 flex-wrap items-center gap-3 rounded-lg border border-border bg-muted/30 p-3">
        <Icon aria-hidden className="size-5 shrink-0 text-muted-foreground" />
        <div className="min-w-32 flex-1">
          <p className="text-sm wrap-anywhere">{description}</p>
          <p className="text-xs text-muted-foreground wrap-anywhere">{host}</p>
        </div>
        <Button variant="outline" size="sm" onClick={() => show(true)}>
          {action}
        </Button>
      </div>
    );

  if (node.component === "Image") {
    const variant = node.variant ?? "mediumFeature";
    const fit = node.fit ?? (variant === "avatar" || variant === "header" ? "cover" : "contain");
    return (
      <img
        src={node.url}
        alt={description}
        referrerPolicy="no-referrer"
        className={cn("max-w-full shrink-0", sizes[variant], fits[fit])}
        onError={() => fail(true)}
      />
    );
  }
  return node.component === "Video" ? (
    <video
      src={node.url}
      aria-label={description}
      className="max-h-80 w-full rounded-lg bg-black"
      controls
      autoPlay
      playsInline
      onError={() => fail(true)}
    />
  ) : (
    <audio
      src={node.url}
      aria-label={description}
      className="w-full"
      controls
      autoPlay
      onError={() => fail(true)}
    />
  );
}
