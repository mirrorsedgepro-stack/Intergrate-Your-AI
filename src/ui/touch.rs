//! Phones and touch screens: the narrow layout, the row of terminal keys above the on-screen keyboard, the system
//! clipboard and the Back button on Android.
use super::*;
use egui::{Key, Modifiers};

/// Below this width (in points) the window is laid out for a phone: one pane, no status bar, and the machine list
/// as a drawer. Desktop windows can't get this narrow; tablets and unfolded phones get the full layout.
pub const COMPACT_WIDTH: f32 = 700.0;

#[derive(Clone, Copy)]
enum Cap { Key(Key), Text(&'static str), Ctrl, Alt, Paste, Keyboard }

/// What an on-screen keyboard lacks, in the order a shell and the agents' prompts need them.
const CAPS: &[(&str, Cap)] = &[
    ("esc", Cap::Key(Key::Escape)), ("tab", Cap::Key(Key::Tab)), ("ctrl", Cap::Ctrl), ("alt", Cap::Alt),
    ("←", Cap::Key(Key::ArrowLeft)), ("↓", Cap::Key(Key::ArrowDown)), ("↑", Cap::Key(Key::ArrowUp)), ("→", Cap::Key(Key::ArrowRight)),
    ("paste", Cap::Paste), ("-", Cap::Text("-")), ("/", Cap::Text("/")), ("|", Cap::Text("|")), ("~", Cap::Text("~")),
    ("home", Cap::Key(Key::Home)), ("end", Cap::Key(Key::End)), ("pgup", Cap::Key(Key::PageUp)), ("pgdn", Cap::Key(Key::PageDown)),
    ("keyboard", Cap::Keyboard),
];

/// The control character Ctrl makes of a typed character (Ctrl+C -> 0x03), where there is one.
pub fn ctrl_byte(c: char) -> Option<u8> {
    Some(match c {
        'a'..='z' => c as u8 - b'a' + 1,
        'A'..='Z' => c as u8 - b'A' + 1,
        '@' | ' ' | '2' => 0x00,
        '[' | '3' => 0x1b,
        '\\' | '4' => 0x1c,
        ']' | '5' => 0x1d,
        '^' | '6' => 0x1e,
        '_' | '-' | '7' | '/' => 0x1f,
        '?' | '8' => 0x7f,
        _ => return None,
    })
}

/// Typed text with the keys row's Ctrl and Alt applied: Ctrl turns a single character into its control character,
/// Alt puts ESC in front (what a terminal sends for Alt+key).
pub fn sticky_bytes(text: &str, ctrl: bool, alt: bool) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() + 1);
    if alt { out.push(0x1b); }
    let mut chars = text.chars();
    match (ctrl, chars.next(), chars.next()) {
        (true, Some(c), None) if ctrl_byte(c).is_some() => out.extend(ctrl_byte(c)),
        _ => out.extend_from_slice(text.as_bytes()),
    }
    out
}

/// The text box the edit bar is for, and when it last had the keyboard.
static BOX: std::sync::Mutex<Option<(egui::Id, f64)>> = std::sync::Mutex::new(None);
/// Where the edit bar's buttons were drawn last frame.
static BAR: std::sync::Mutex<Vec<(egui::Rect, Edit)>> = std::sync::Mutex::new(Vec::new());
#[derive(Clone, Copy, PartialEq)]
enum Edit { Paste, Copy, Cut, All, Done }
/// The height of the edit bar while it is on screen (a text box has the keyboard on a touch screen), else nothing:
/// dialogs leave it that much room.
pub fn edit_bar_height(touch: bool) -> f32 { if touch && BOX.lock().unwrap().is_some() { 46.0 } else { 0.0 } }

fn key_cap(ui: &mut egui::Ui, label: &str, on: bool) -> egui::Response {
    let galley = ui.painter().layout_no_wrap(label.to_string(), FontId::monospace(13.0), if on { BG } else { TEXT });
    let (rect, resp) = ui.allocate_exact_size(Vec2::new((galley.size().x + 18.0).max(38.0), 32.0), egui::Sense::click());
    let fill = if on { BRAND } else if resp.is_pointer_button_down_on() { PANEL3 } else { PANEL2 };
    ui.painter().rect(rect, 7.0, fill, egui::Stroke::new(1.0, LINE2), egui::StrokeKind::Inside);
    ui.painter().galley(rect.center() - galley.size() / 2.0, galley, TEXT);
    resp
}

/// What the on-screen keyboard typed (see `android::take_typed`), as input events: runs of text, and key presses
/// for backspace, Enter and forward delete.
#[cfg_attr(not(any(target_os = "android", test)), allow(dead_code))]
pub fn typed_events(typed: &str) -> Vec<egui::Event> {
    let mut events = Vec::new();
    let mut text = String::new();
    for c in typed.chars() {
        let key = match c { '\u{8}' => Key::Backspace, '\r' | '\n' => Key::Enter, '\u{7f}' => Key::Delete, _ => { text.push(c); continue } };
        if !text.is_empty() { events.push(egui::Event::Text(std::mem::take(&mut text))); }
        for pressed in [true, false] { events.push(egui::Event::Key { key, physical_key: None, pressed, repeat: false, modifiers: egui::Modifiers::default() }); }
    }
    if !text.is_empty() { events.push(egui::Event::Text(text)); }
    events
}

impl App {
    pub(super) fn set_compact(&mut self, compact: bool) {
        self.compact = compact;
        if compact && self.layout != 1 { self.set_layout(1); }
        if !compact { self.drawer = false; }
    }

    /// The machine list on a phone: opened from the title bar, closed by picking a session.
    pub fn toggle_drawer(&mut self) {
        self.drawer = !self.drawer;
        self.menu = None;
        if self.drawer && self.team.open { self.toggle_team(); }
    }

    /// Paste the system clipboard into whatever has the keyboard.
    pub fn request_paste(&mut self) {
        #[cfg(not(target_os = "android"))]
        self.ctx.send_viewport_cmd(egui::ViewportCommand::RequestPaste);
        #[cfg(target_os = "android")]
        match crate::android::get_clipboard() {
            Ok(Some(text)) => { self.pending_events.push(egui::Event::Paste(text)); self.ctx.request_repaint(); }
            Ok(None) => self.toast_warn("There is no text on the clipboard"),
            Err(()) => self.toast_bad("Android didn't let Nexus read the clipboard"),
        }
    }

    /// On Android egui keeps copied text inside the app: hand it to the system clipboard as well.
    pub(super) fn sync_clipboard(&mut self) {
        #[cfg(target_os = "android")]
        {
            let copied = self.ctx.output(|o| o.commands.iter().rev().find_map(|c| match c { egui::OutputCommand::CopyText(t) => Some(t.clone()), _ => None }));
            if let Some(text) = copied { if !crate::android::set_clipboard(&text) { self.toast_warn("Couldn't reach the clipboard"); } }
        }
    }

    /// Before each frame on Android: keep clear of the system bars and the on-screen keyboard, give the Back button
    /// a meaning, and deliver pasted text.
    #[cfg(target_os = "android")]
    pub(super) fn android_input(&mut self, raw: &mut egui::RawInput) {
        let ppp = self.ctx.pixels_per_point().max(0.5);
        let (left, top, right, bottom) = crate::android::insets();
        // The keyboard slides in over several frames and, on Android 15 and newer, without resizing the window:
        // keep drawing while the free area is still changing.
        static LAST: std::sync::Mutex<(f32, f32, f32, f32)> = std::sync::Mutex::new((0.0, 0.0, 0.0, 0.0));
        if std::mem::replace(&mut *LAST.lock().unwrap(), (left, top, right, bottom)) != (left, top, right, bottom) { self.ctx.request_repaint_after(std::time::Duration::from_millis(30)); }
        raw.safe_area_insets = Some(egui::SafeAreaInsets(egui::epaint::MarginF32 { left: left / ppp, right: right / ppp, top: top / ppp, bottom: bottom / ppp }));
        // Back closes whatever is open on top (the same as Escape); with nothing open it shows or hides the machine list.
        let overlay = self.overlay_open() || self.menu.is_some();
        let mut back = false;
        raw.events.retain_mut(|e| {
            let egui::Event::Key { key, pressed, .. } = e else { return true };
            if *key != Key::BrowserBack { return true; }
            if overlay { *key = Key::Escape; return true; }
            back |= *pressed;
            false
        });
        if back {
            if self.team.open { self.toggle_team(); } else if self.compact { self.toggle_drawer(); }
        }
        self.edit_bar_input(raw);
        raw.events.append(&mut self.pending_events);
        if let Some(typed) = crate::android::take_typed() { raw.events.extend(typed_events(&typed)); }
    }

    /// On a touch screen a text box has no Ctrl+V and no right click: while one has the keyboard, a bar along the
    /// bottom (just above the on-screen keyboard) offers Paste, Copy, Cut, Select all and Done.
    pub(super) fn draw_edit_bar(&mut self) {
        let now = self.ctx.input(|i| i.time);
        let focused = self.ctx.memory(|m| m.focused()).filter(|id| egui::TextEdit::load_state(&self.ctx, *id).is_some());
        {
            let mut slot = BOX.lock().unwrap();
            if let Some(id) = focused { *slot = Some((id, now)); }
            // A moment's grace, so the bar doesn't flicker as the keyboard moves from one box to the next.
            if slot.is_none_or(|(_, seen)| now - seen > 0.3) { *slot = None; BAR.lock().unwrap().clear(); return; }
        }
        let area = self.ctx.content_rect();
        let mut caps = Vec::new();
        egui::Area::new(egui::Id::unique("edit-bar")).order(egui::Order::Tooltip).interactable(false).fixed_pos(egui::pos2(area.left(), area.bottom() - 46.0)).show(&self.ctx, |ui| {
            egui::Frame::new().fill(BG2).stroke(egui::Stroke::new(1.0, LINE2)).inner_margin(egui::Margin::symmetric(8, 6)).show(ui, |ui| {
                ui.set_width(area.width() - 16.0);
                ui.horizontal(|ui| {
                    ui.spacing_mut().item_spacing.x = 6.0;
                    for (label, edit) in [("paste", Edit::Paste), ("copy", Edit::Copy), ("cut", Edit::Cut), ("select all", Edit::All)] { caps.push((key_cap(ui, label, false).rect, edit)); }
                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| caps.push((key_cap(ui, "done", true).rect, Edit::Done)));
                });
            });
        });
        *BAR.lock().unwrap() = caps;
    }

    /// A phone's on-screen keyboard follows the frame's keyboard request, and putting it away and bringing it back
    /// is slow and jarring. Hold the request through gaps of a moment (the keyboard moving from one text box to the
    /// next, a pane being redrawn), so the keyboard only goes when nothing has wanted it for a while.
    pub(super) fn steady_keyboard(&mut self) {
        static LAST: std::sync::Mutex<Option<(egui::output::IMEOutput, f64)>> = std::sync::Mutex::new(None);
        let now = self.ctx.input(|i| i.time);
        let mut last = LAST.lock().unwrap();
        match self.ctx.output(|o| o.ime) {
            Some(ime) => *last = Some((ime, now)),
            None => match *last {
                Some((ime, at)) if now - at < 0.35 => { self.ctx.output_mut(|o| o.ime = Some(ime)); self.ctx.request_repaint_after(std::time::Duration::from_millis(120)); }
                _ => *last = None,
            },
        }
        drop(last);
        let (wanted, poke) = (self.ctx.output(|o| o.ime.is_some()), std::mem::take(&mut self.kb_poke));
        // On Android the app shows and hides the keyboard itself, against its own text field (NexusActivity), and
        // only when what it wants changes: the windowing library would hide and show it again to reset a text box,
        // and asks the system in a way some keyboards answer by closing.
        #[cfg(target_os = "android")]
        if crate::android::has_typing() {
            use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
            static SHOWN: AtomicBool = AtomicBool::new(false);
            static FOCUSED: AtomicBool = AtomicBool::new(true);
            // Coming back to the app, the system has put the keyboard away: ask again.
            let focused = self.ctx.input(|i| i.focused);
            let back = focused && !FOCUSED.swap(focused, Relaxed);
            if SHOWN.swap(wanted, Relaxed) != wanted || (wanted && (poke || back)) { crate::android::set_keyboard(wanted); }
            self.ctx.output_mut(|o| o.ime = None);
            // What is typed wakes the app; should a keyboard's wake-up not arrive, this collects it anyway.
            if wanted { self.ctx.request_repaint_after(std::time::Duration::from_millis(100)); }
        }
        #[cfg(not(target_os = "android"))]
        let _ = (wanted, poke);
    }

    /// Taps on the edit bar, taken out of the input before egui sees them: a tap egui saw would be a tap outside
    /// the text box, which makes the box give up the keyboard and its selection before Copy or Cut could use it.
    pub(super) fn edit_bar_input(&mut self, raw: &mut egui::RawInput) {
        let caps = BAR.lock().unwrap().clone();
        if caps.is_empty() { return; }
        let Some(id) = BOX.lock().unwrap().map(|(id, _)| id) else { return };
        let bar = caps.iter().fold(egui::Rect::NOTHING, |r, (c, _)| r.union(*c)).expand2(Vec2::new(400.0, 8.0));
        let mut tapped = None;
        raw.events.retain(|e| match e {
            egui::Event::PointerButton { pos, pressed, button: egui::PointerButton::Primary, .. } if bar.contains(*pos) => {
                if *pressed { tapped = tapped.or(caps.iter().find(|(c, _)| c.expand(3.0).contains(*pos)).map(|(_, edit)| *edit)); }
                false
            }
            egui::Event::Touch { pos, .. } if bar.contains(*pos) => false,
            _ => true,
        });
        match tapped {
            None => {}
            Some(Edit::Done) => { *BOX.lock().unwrap() = None; BAR.lock().unwrap().clear(); self.ctx.memory_mut(|m| m.surrender_focus(id)); }
            Some(Edit::Paste) => self.request_paste(),
            Some(Edit::Copy) => raw.events.push(egui::Event::Copy),
            Some(Edit::Cut) => raw.events.push(egui::Event::Cut),
            Some(Edit::All) => raw.events.push(egui::Event::Key { key: Key::A, physical_key: None, pressed: true, repeat: false, modifiers: Modifiers::COMMAND }),
        }
        if tapped.is_some() { self.ctx.request_repaint(); }
    }

    /// The keys an on-screen keyboard doesn't have. Ctrl and Alt stay down for the next key only.
    pub(super) fn draw_keys_row(&mut self, ui: &mut egui::Ui) {
        let Some(id) = self.focused() else { return };
        let mut pressed: Option<Cap> = None;
        egui::Panel::bottom("keys-row").exact_size(42.0).frame(egui::Frame::new().fill(BG2).inner_margin(egui::Margin::symmetric(6, 5))).show(ui, |ui| {
            egui::ScrollArea::horizontal().id_salt("keys-row").scroll_bar_visibility(egui::scroll_area::ScrollBarVisibility::AlwaysHidden).show(ui, |ui| {
                ui.horizontal_centered(|ui| {
                    ui.spacing_mut().item_spacing.x = 5.0;
                    for (label, cap) in CAPS {
                        let on = match cap { Cap::Ctrl => self.sticky_ctrl, Cap::Alt => self.sticky_alt, Cap::Keyboard => !self.kb_hidden, _ => false };
                        if key_cap(ui, label, on).clicked() { pressed = Some(*cap); }
                    }
                });
            });
        });
        let Some(cap) = pressed else { return };
        let (ctrl, alt) = (self.sticky_ctrl, self.sticky_alt);
        match cap {
            Cap::Ctrl => self.sticky_ctrl = !ctrl,
            Cap::Alt => self.sticky_alt = !alt,
            Cap::Keyboard => self.kb_hidden = !self.kb_hidden,
            Cap::Paste => self.request_paste(),
            Cap::Key(key) => {
                let mods = Modifiers { ctrl, alt, ..Modifiers::NONE };
                if let Some(bytes) = self.sessions.get(&id).and_then(|s| s.term.key_bytes(key, mods)) { self.input(id, &bytes); }
                (self.sticky_ctrl, self.sticky_alt) = (false, false);
            }
            Cap::Text(text) => {
                self.input(id, &sticky_bytes(text, ctrl, alt));
                (self.sticky_ctrl, self.sticky_alt) = (false, false);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn typed_text_becomes_text_and_keys() {
        let got = typed_events("ls -la\rab\u{8}\u{8}é\u{7f}");
        let short: Vec<String> = got.iter().map(|e| match e {
            egui::Event::Text(t) => format!("T:{t}"),
            egui::Event::Key { key, pressed, .. } => format!("{}{}", if *pressed { "+" } else { "-" }, key.name()),
            _ => "?".into(),
        }).collect();
        assert_eq!(short, ["T:ls -la", "+Enter", "-Enter", "T:ab", "+Backspace", "-Backspace", "+Backspace", "-Backspace", "T:é", "+Delete", "-Delete"]);
        assert!(typed_events("").is_empty());
    }

    #[test]
    fn sticky_ctrl_and_alt_make_the_bytes_a_keyboard_would() {
        assert_eq!(sticky_bytes("c", true, false), [0x03]);
        assert_eq!(sticky_bytes("C", true, false), [0x03]);
        assert_eq!(sticky_bytes("[", true, false), [0x1b]);
        assert_eq!(sticky_bytes(" ", true, false), [0x00]);
        assert_eq!(sticky_bytes("b", false, true), [0x1b, b'b']);
        assert_eq!(sticky_bytes("x", true, true), [0x1b, 0x18]);
        // Nothing to make of these: they are typed as they are.
        assert_eq!(sticky_bytes("é", true, false), "é".as_bytes());
        assert_eq!(sticky_bytes("ls", true, false), b"ls");
        assert_eq!(sticky_bytes("d", false, false), b"d");
    }

    #[test]
    fn the_keys_row_has_each_label_once() {
        let mut seen = std::collections::HashSet::new();
        assert!(CAPS.iter().all(|(label, _)| seen.insert(*label)));
    }
}
