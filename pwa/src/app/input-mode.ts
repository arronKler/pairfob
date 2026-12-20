import { setSoftKeyboardReader } from "../shared/ui/dom/input-mode";
import { keyboardIsOpen } from "./viewport";

setSoftKeyboardReader(keyboardIsOpen);

export {
  bindInputMode,
  commandKOffered,
  hardwareKeyboard,
  hasTouch,
  macPlatform,
  noteKeydown,
  pointerFine,
  resetInputMode,
  subscribeHardwareKeyboard,
  useHardwareKeyboard,
  usePointerFine,
} from "../shared/ui/dom/input-mode";
