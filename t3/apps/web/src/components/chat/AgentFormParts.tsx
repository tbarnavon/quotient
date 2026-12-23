import { useState, type ReactNode } from "react";
import { Tabs } from "@base-ui/react/tabs";
import * as L from "lucide-react";
import type { Of } from "@t3tools/shared/a2ui";
import { Button, type ButtonVariant } from "../ui/button";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";

const glyphs: Record<string, L.LucideIcon> = {
  accountCircle: L.CircleUser,
  add: L.Plus,
  arrowBack: L.ArrowLeft,
  arrowForward: L.ArrowRight,
  attachFile: L.Paperclip,
  calendarToday: L.Calendar,
  call: L.Phone,
  camera: L.Camera,
  check: L.Check,
  close: L.X,
  delete: L.Trash2,
  download: L.Download,
  edit: L.Pencil,
  event: L.CalendarDays,
  error: L.CircleAlert,
  fastForward: L.FastForward,
  favorite: L.Heart,
  favoriteOff: L.HeartOff,
  folder: L.Folder,
  help: L.CircleHelp,
  home: L.House,
  info: L.Info,
  locationOn: L.MapPin,
  lock: L.Lock,
  lockOpen: L.LockOpen,
  mail: L.Mail,
  menu: L.Menu,
  moreVert: L.EllipsisVertical,
  moreHoriz: L.Ellipsis,
  notificationsOff: L.BellOff,
  notifications: L.Bell,
  pause: L.Pause,
  payment: L.CreditCard,
  person: L.User,
  phone: L.Phone,
  photo: L.Image,
  play: L.Play,
  print: L.Printer,
  refresh: L.RefreshCw,
  rewind: L.Rewind,
  search: L.Search,
  send: L.Send,
  settings: L.Settings,
  share: L.Share2,
  shoppingCart: L.ShoppingCart,
  skipNext: L.SkipForward,
  skipPrevious: L.SkipBack,
  star: L.Star,
  starHalf: L.StarHalf,
  starOff: L.StarOff,
  stop: L.Square,
  upload: L.Upload,
  visibility: L.Eye,
  visibilityOff: L.EyeOff,
  volumeDown: L.Volume1,
  volumeMute: L.Volume,
  volumeOff: L.VolumeX,
  volumeUp: L.Volume2,
  warning: L.TriangleAlert,
};

export function AgentFormIcon({ name }: { name: string }) {
  const Glyph = glyphs[name] ?? L.Circle;
  return (
    <Glyph
      role="img"
      aria-label={name.replace(/[A-Z]/g, (letter) => " " + letter.toLowerCase())}
      className="size-5 shrink-0"
    />
  );
}

export function AgentFormTabs({
  node,
  draw,
}: {
  node: Of<"Tabs">;
  draw: (id: string) => ReactNode;
}) {
  return (
    <Tabs.Root defaultValue={0} className="flex w-full min-w-0 flex-col gap-3">
      <Tabs.List activateOnFocus className="flex gap-1 overflow-x-auto border-b border-border">
        {node.tabs.map((tab, index) => (
          <Tabs.Tab
            key={index}
            value={index}
            className="-mb-px shrink-0 cursor-pointer border-b-2 border-transparent px-3 py-1.5 text-sm font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:bg-muted data-active:border-primary data-active:text-foreground"
          >
            {tab.title}
          </Tabs.Tab>
        ))}
      </Tabs.List>
      {node.tabs.map((tab, index) => (
        <Tabs.Panel key={index} value={index} className="flex flex-col outline-none">
          {draw(tab.child)}
        </Tabs.Panel>
      ))}
    </Tabs.Root>
  );
}

export function AgentFormModal({
  label,
  variant,
  sent,
  children,
}: {
  label: string;
  variant: ButtonVariant;
  /** A sent form has nothing left to do in its modal. */
  sent: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant={variant} onClick={() => setOpen(true)} aria-haspopup="dialog">
        {label}
      </Button>
      <Dialog open={open && !sent} onOpenChange={setOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{label}</DialogTitle>
          </DialogHeader>
          <DialogPanel>{children}</DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}
