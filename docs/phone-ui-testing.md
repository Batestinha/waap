# Repeatable phone UI tests

`scripts/phone-ui/driver.py` drives the real Android UI through ADB and UI Automator. It needs Python 3 and an already authorized ADB connection. No scrcpy, rooted phone, app data access, or extra Android app is required. Browser actions still happen through the real WAAP operator console; this helper handles the phone side of linking and verification.

Select the phone explicitly on every invocation. Substitute the authorized phone's IP address and your ADB installation:

```sh
export ADB=/path/to/platform-tools/adb
"$ADB" connect PHONE_IP:5555
python3 scripts/phone-ui/driver.py --serial PHONE_IP:5555 check
python3 scripts/phone-ui/driver.py --serial PHONE_IP:5555 inspect
```

WhatsApp's animated settings screen can prevent the stock `uiautomator dump` command from becoming idle. Build the supplied one-shot accessibility helper with an existing JDK and Android SDK, then select it for all replay commands:

```sh
python3 scripts/phone-ui/build-helper.py \
  --android-jar /path/to/Android/Sdk/platforms/android-36/android.jar \
  --d8 /path/to/Android/Sdk/build-tools/36.1.0/d8 \
  --output /private/test/phone-ui.jar
export PHONE_UI_HELPER=/private/test/phone-ui.jar
```

The helper runs through `app_process` under ADB's shell identity, reads the current accessibility tree without waiting for idle, and disconnects immediately. It installs no APK or persistent service. The driver uploads one uniquely named JAR per invocation and removes that exact file on exit. The Java helper uses Android framework interfaces that can change between Android versions; build and verify it against the phone used for the run. Keep the phone unlocked with WhatsApp in English for the bundled scenario. Known Bitwarden autofill suggestions are dismissed without opening the vault.

Prepare the test account for a new provider link. The journey checks the phone model, opens the WhatsApp profile, checks its name and phone number, opens Linked devices, and selects linking by phone number. It works from the main app, settings, or an unfinished linking screen. It does not log out existing devices. Phone numbers and account names belong in private run configuration, not checked-in scenarios.

```sh
python3 scripts/phone-ui/driver.py --serial PHONE_IP:5555 \
  run scripts/phone-ui/scenarios/prepare-whatsapp-link.json \
  --param accountName=TEST_ACCOUNT_NAME --param accountPhone=TEST_PHONE_NUMBER
```

Request the provider's pairing code in the operator console. Pipe that code from the private browser context into `enter-link-code`; never include the code in a command argument, transcript, screenshot, or saved scenario. The command reads stdin, verifies each of the eight input fields, dismisses the known Bitwarden save prompt, and waits for the phone to return to Linked devices. It prints device labels without the code. Verify that the console also reports the WhatsApp connection linked. Bots have no secondary providers; the console's WhatsApp Web viewer links its own device.

Other supported actions:

```sh
python3 scripts/phone-ui/driver.py --serial PHONE_IP:5555 tap --text 'Linked devices'
python3 scripts/phone-ui/driver.py --serial PHONE_IP:5555 wait --text 'Enter code'
python3 scripts/phone-ui/driver.py --serial PHONE_IP:5555 key KEYCODE_BACK
python3 scripts/phone-ui/driver.py --serial PHONE_IP:5555 screenshot /private/test/phone.png
python3 -m unittest discover -s scripts/phone-ui -p 'test_*.py'
```

Selectors use exact `id`, `text`, `desc`, `class`, or `package` values observed by `inspect`. Tap and wait steps refresh the UI hierarchy and use current bounds. An ambiguous selector fails without tapping. Each ADB command and UI wait has a deadline; mutations are never blindly retried. Scenario files support `wait`, `tap`, `key`, `prepare-link`, and `enter-link-code`. Supply `run --secret-stdin` only when a scenario needs the pairing code.

Tap and wait selector values also accept `${parameterName}` placeholders. For example, open the disposable community on the phone and repeat this assertion after creating its subgroup in the operator console:

```sh
python3 scripts/phone-ui/driver.py --serial PHONE_IP:5555 \
  run scripts/phone-ui/scenarios/verify-community-child.json \
  --param communityName=TEST_COMMUNITY_NAME --param childName=TEST_CHILD_NAME
```

The assertion checks both exact labels in WhatsApp and reports only step results. Missing parameters fail before the affected UI action.

The stock snapshot path removes its uniquely named phone XML file after every inspection, including failed inspections. The driver never kills the ADB server or disconnects another session. Password and pairing input fields are redacted from inspection output; screenshots of pairing/password screens are refused. Screenshots use exclusive creation and mode 0600. Keep the helper JAR and screenshots in a private task directory, track exact fixture IDs separately, and remove these artifacts and test groups/communities after the run. Persist only reviewed test evidence that contains no credentials.
