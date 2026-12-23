import IconBellOff from "@tabler/icons-react-native/IconBellOff";
import IconBell from "@tabler/icons-react-native/IconBell";
import IconCalendar from "@tabler/icons-react-native/IconCalendar";
import IconCreditCard from "@tabler/icons-react-native/IconCreditCard";
import IconDownload from "@tabler/icons-react-native/IconDownload";
import IconHeart from "@tabler/icons-react-native/IconHeart";
import IconHeartOff from "@tabler/icons-react-native/IconHeartOff";
import IconHelp from "@tabler/icons-react-native/IconHelp";
import IconLock from "@tabler/icons-react-native/IconLock";
import IconLockOpen from "@tabler/icons-react-native/IconLockOpen";
import IconMapPin from "@tabler/icons-react-native/IconMapPin";
import IconPaperclip from "@tabler/icons-react-native/IconPaperclip";
import IconPhone from "@tabler/icons-react-native/IconPhone";
import IconPhoneCall from "@tabler/icons-react-native/IconPhoneCall";
import IconPlayerSkipBack from "@tabler/icons-react-native/IconPlayerSkipBack";
import IconPlayerSkipForward from "@tabler/icons-react-native/IconPlayerSkipForward";
import IconPlayerStop from "@tabler/icons-react-native/IconPlayerStop";
import IconPlayerTrackNext from "@tabler/icons-react-native/IconPlayerTrackNext";
import IconPlayerTrackPrev from "@tabler/icons-react-native/IconPlayerTrackPrev";
import IconPrinter from "@tabler/icons-react-native/IconPrinter";
import IconSend from "@tabler/icons-react-native/IconSend";
import IconShoppingCart from "@tabler/icons-react-native/IconShoppingCart";
import IconStarHalfFilled from "@tabler/icons-react-native/IconStarHalfFilled";
import IconStarOff from "@tabler/icons-react-native/IconStarOff";
import IconUpload from "@tabler/icons-react-native/IconUpload";
import IconVolume from "@tabler/icons-react-native/IconVolume";
import IconVolume2 from "@tabler/icons-react-native/IconVolume2";
import IconVolume3 from "@tabler/icons-react-native/IconVolume3";
import IconVolumeOff from "@tabler/icons-react-native/IconVolumeOff";
import { View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { useControlTheme } from "../../components/ui/useControlTheme";

/** Each catalog icon as an app symbol, or as a Tabler drawing where the app has no symbol. */
const ICONS: Record<string, Extract<AppSymbolName, string> | typeof IconHelp> = {
  accountCircle: "person.crop.circle",
  add: "plus",
  arrowBack: "arrow.left",
  arrowForward: "arrow.right",
  attachFile: IconPaperclip,
  calendarToday: IconCalendar,
  call: IconPhoneCall,
  camera: "camera",
  check: "checkmark",
  close: "xmark",
  delete: "trash",
  download: IconDownload,
  edit: "pencil",
  event: IconCalendar,
  error: "exclamationmark.circle",
  fastForward: IconPlayerTrackNext,
  favorite: IconHeart,
  favoriteOff: IconHeartOff,
  folder: "folder",
  help: IconHelp,
  home: "house",
  info: "info.circle",
  locationOn: IconMapPin,
  lock: IconLock,
  lockOpen: IconLockOpen,
  mail: "envelope.badge",
  menu: "line.3.horizontal",
  moreVert: "ellipsis.circle",
  moreHoriz: "ellipsis",
  notificationsOff: IconBellOff,
  notifications: IconBell,
  pause: "pause",
  payment: IconCreditCard,
  person: "person.fill",
  phone: IconPhone,
  photo: "photo",
  play: "play",
  print: IconPrinter,
  refresh: "arrow.clockwise",
  rewind: IconPlayerTrackPrev,
  search: "magnifyingglass",
  send: IconSend,
  settings: "gearshape",
  share: "square.and.arrow.up",
  shoppingCart: IconShoppingCart,
  skipNext: IconPlayerSkipForward,
  skipPrevious: IconPlayerSkipBack,
  star: "star.fill",
  starHalf: IconStarHalfFilled,
  starOff: IconStarOff,
  stop: IconPlayerStop,
  upload: IconUpload,
  visibility: "eye",
  visibilityOff: "eye.slash",
  volumeDown: IconVolume2,
  volumeMute: IconVolume3,
  volumeOff: IconVolumeOff,
  volumeUp: IconVolume,
  warning: "exclamationmark.triangle",
};

export function AgentFormIcon({ name, size = 22 }: { name: string; size?: number }) {
  const { colors } = useControlTheme();
  const icon = ICONS[name] ?? IconHelp;
  if (typeof icon !== "string") {
    const Drawn = icon;
    return (
      <View accessible accessibilityRole="image" accessibilityLabel={name}>
        <Drawn size={size} color={String(colors["--color-foreground"])} />
      </View>
    );
  }
  return (
    <View accessible accessibilityRole="image" accessibilityLabel={name}>
      <SymbolView
        name={icon}
        size={size}
        type="monochrome"
        tintColorClassName="accent-foreground"
      />
    </View>
  );
}
