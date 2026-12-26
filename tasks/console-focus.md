# After Record or the screenshot button, typing goes to the VM again

Needs: 60 minutes

## The problem

In a VM's console, click **Record** or the screenshot button (📷), then type. The keys go to the
button, not to the VM, until the VM's screen is clicked. The first space even presses the button
again, which stops the recording. The cause is known: the button keeps the keyboard focus.

Typing should go to the VM right after the click, without clicking its screen first.

## Where to look

- `web/public/console.html`: the buttons are `#shot` and `#rec`. Their `onclick` code is under the
  comment "Screenshot and screen recording".
- The same file already gives the VM the keyboard when the console connects: look for
  `rfb.addEventListener('connect'`. Follow the same conditions, so that phones and view-only share
  links stay as they are. `rfb` is `null` while the console isn't connected.

## Done when

- After a click on the screenshot button, on Record, and on Stop recording, the VM's screen has the
  focus: `document.activeElement` is the `canvas` in `#screen`.
- The buttons still do their work: Record still changes to "⏹ Stop recording" and back.
- A new test in `web/test/browser.test.js` checks this. Put it after the test whose name starts with
  "console: a StackMini that restarts is tried again" and copy how that one opens the console with a
  made-up connection. In the test, call `focus()` on the button before `click()`, because a click made by a
  script doesn't move the focus as a real one does.
- The new test fails without your change to `console.html` and passes with it. Run only that test with
  `cd web && node --test --test-name-pattern="PART OF ITS NAME" test/browser.test.js`.
- `./scripts/check.sh` prints `ALL CHECKS PASSED`.
- Its line under "Known problems" in TODO.md is ticked off, and CHANGELOG.md has one line under
  "Unreleased".

## Leave alone

- The other buttons, `console-tools.js` and `console-touch.js`.
- All other tests.
