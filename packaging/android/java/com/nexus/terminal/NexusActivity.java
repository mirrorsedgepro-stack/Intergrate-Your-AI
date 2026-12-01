package com.nexus.terminal;

import android.app.NativeActivity;
import android.content.Context;
import android.os.Bundle;
import android.text.InputType;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.BaseInputConnection;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.view.inputmethod.InputMethodManager;

/**
 * The app's only Java: typing from the on-screen keyboard.
 *
 * A plain NativeActivity has no text field, so a keyboard has nothing to type into. Some keyboards then fall back
 * to sending key presses; others (Samsung's, with predictive text on) send nothing at all. This activity adds an
 * invisible one-pixel text field that accepts what any keyboard commits and queues it for the app, which collects
 * it once per frame (src/android.rs). It also shows and hides the keyboard against that field.
 *
 * The queue is a string: text as typed, with '\b' for a backspace, '\r' for Enter and '\u007f' for a forward
 * delete. Keys that are not text (arrows, Tab, Escape) and everything from a hardware keyboard still arrive as
 * key events, the way they always did.
 */
public class NexusActivity extends NativeActivity {
    private final StringBuilder typed = new StringBuilder();
    private TypingView typing;
    private volatile boolean wanted;
    private volatile int shown, refused, commits;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        typing = new TypingView(this);
        addContentView(typing, new ViewGroup.LayoutParams(1, 1));
        typing.requestFocus();
    }

    /** Show or hide the on-screen keyboard. Called from the app's own thread. */
    public void setKeyboard(final boolean show) {
        runOnUiThread(new Runnable() {
            @Override public void run() { wanted = show; apply(3); }
        });
    }

    /** What was typed since the last call, or null. Called from the app's own thread. */
    public String takeTyped() {
        synchronized (typed) {
            if (typed.length() == 0) return null;
            String all = typed.toString();
            typed.setLength(0);
            return all;
        }
    }

    /** For Settings: enough to tell from a screenshot what the keyboard is doing. */
    public String keyboardState() {
        TypingView view = typing;
        return "wanted " + wanted + " · shown " + shown + " · refused " + refused + " · typed " + commits
            + " · field " + (view != null && view.hasFocus() ? "focused" : "unfocused") + " · window " + (hasWindowFocus() ? "focused" : "unfocused");
    }

    // The system refuses to show the keyboard while the window is still gaining focus: try again a moment later.
    private void apply(final int tries) {
        InputMethodManager imm = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
        if (imm == null || typing == null) return;
        if (!wanted) { imm.hideSoftInputFromWindow(typing.getWindowToken(), 0); return; }
        if (!typing.hasFocus()) typing.requestFocus();
        if (imm.showSoftInput(typing, 0)) { shown++; return; }
        refused++;
        if (tries > 0) typing.postDelayed(new Runnable() {
            @Override public void run() { if (wanted) apply(tries - 1); }
        }, 200);
    }

    private void queue(String text) {
        if (text.isEmpty()) return;
        synchronized (typed) { typed.append(text); }
        commits++;
    }

    private final class TypingView extends View {
        TypingView(Context context) {
            super(context);
            setFocusable(true);
            setFocusableInTouchMode(true);
        }

        @Override public boolean onCheckIsTextEditor() { return true; }

        @Override
        public InputConnection onCreateInputConnection(EditorInfo out) {
            // A "visible password" without suggestions: every keyboard then sends each character as it is typed,
            // with no prediction, autocorrection or automatic capitals. That is what a terminal needs.
            out.inputType = InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS;
            out.imeOptions = EditorInfo.IME_FLAG_NO_EXTRACT_UI | EditorInfo.IME_FLAG_NO_FULLSCREEN | EditorInfo.IME_FLAG_NO_ENTER_ACTION | EditorInfo.IME_ACTION_NONE;
            out.initialSelStart = 0;
            out.initialSelEnd = 0;
            return new Typing(this);
        }
    }

    private final class Typing extends BaseInputConnection {
        // Text the keyboard is still composing (a word being swiped or predicted). It has already been sent on:
        // when the keyboard changes it, the difference is sent as backspaces and new text.
        private String composing = "";

        Typing(View view) { super(view, false); }

        @Override public boolean commitText(CharSequence text, int newCursorPosition) { replace(text); composing = ""; return true; }
        @Override public boolean setComposingText(CharSequence text, int newCursorPosition) { composing = replace(text); return true; }
        @Override public boolean finishComposingText() { composing = ""; return true; }
        @Override public boolean performEditorAction(int action) { send("\r"); return true; }

        @Override
        public boolean deleteSurroundingText(int before, int after) {
            StringBuilder out = new StringBuilder();
            for (int n = Math.min(before, 256); n > 0; n--) out.append('\b');
            for (int n = Math.min(after, 256); n > 0; n--) out.append('\u007f');
            composing = "";
            send(out.toString());
            return true;
        }

        @Override public boolean deleteSurroundingTextInCodePoints(int before, int after) { return deleteSurroundingText(before, after); }

        @Override
        public boolean sendKeyEvent(KeyEvent event) {
            int action = event.getAction(), code = event.getKeyCode();
            if (action == KeyEvent.ACTION_MULTIPLE && code == KeyEvent.KEYCODE_UNKNOWN) {
                String characters = event.getCharacters();
                if (characters != null) send(characters.replace('\n', '\r'));
                return true;
            }
            if (event.isCtrlPressed() || event.isAltPressed() || event.isMetaPressed()) return super.sendKeyEvent(event);
            String text = null;
            if (code == KeyEvent.KEYCODE_DEL) text = "\b";
            else if (code == KeyEvent.KEYCODE_FORWARD_DEL) text = "\u007f";
            else if (code == KeyEvent.KEYCODE_ENTER || code == KeyEvent.KEYCODE_NUMPAD_ENTER) text = "\r";
            else {
                int ch = event.getUnicodeChar();
                if (ch >= 32 && ch != 127 && Character.isValidCodePoint(ch)) text = new String(Character.toChars(ch));
            }
            // Arrows, Tab, Escape and the like: on as key events.
            if (text == null) return super.sendKeyEvent(event);
            if (action == KeyEvent.ACTION_DOWN) send(text);
            return true;
        }

        // Turn what was being composed into `text`; returns the text as it now stands.
        private String replace(CharSequence text) {
            String now = text == null ? "" : text.toString().replace('\n', '\r');
            int same = 0, most = Math.min(composing.length(), now.length());
            while (same < most && composing.charAt(same) == now.charAt(same)) same++;
            if (same > 0 && Character.isHighSurrogate(composing.charAt(same - 1))) same--;
            StringBuilder out = new StringBuilder();
            for (int n = composing.codePointCount(same, composing.length()); n > 0; n--) out.append('\b');
            out.append(now, same, now.length());
            send(out.toString());
            return now;
        }

        private void send(String text) {
            if (text.isEmpty()) return;
            queue(text);
            // The app sleeps until something happens: an unknown key press wakes it, and means nothing else.
            super.sendKeyEvent(new KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_UNKNOWN));
        }
    }
}
