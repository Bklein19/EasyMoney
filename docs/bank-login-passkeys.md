# Bank login with password managers and passkeys

EasyMoney opens installed Google Chrome with a separate persistent profile for
each bank connection. Users complete sign-in, MFA, and passkey approval there;
the connector resumes authenticated downloads afterward. EasyMoney retains bank
session state in that connection's private profile. It does not read the
1Password vault or implement its own passkey authenticator.

## 1Password

The shared browser launcher allows extensions installed by the user in the bank
connection's Chrome profile. Playwright normally adds `--disable-extensions`;
EasyMoney excludes that default, as well as `--enable-automation`, which suppresses
Chrome's password-saving UI.

An extension installed in everyday Chrome is not automatically installed in these
separate profiles. During a bank's interactive sign-in, install the official
1Password Chrome Web Store extension in that browser profile and connect it to
the 1Password desktop app. This setup is per connection profile. EasyMoney does
not install extensions, unlock 1Password, or copy vault data between profiles.

Use 1Password's normal passkey prompt when the bank supports passkeys. Extension
installation and actual passkey authentication require user verification; allowing
extensions at launch alone does not establish that a bank login works.

## Apple Passwords

Chrome supports iCloud Keychain passkeys on macOS 13.5 and later. When the bank
requests a passkey, approve the native macOS prompt. Chrome may first request
permission to use iCloud Keychain. This does not require a 1Password extension.

The native flow has not yet been verified through an EasyMoney bank connection.
Do not infer it works from the WebAuthn API existing or from a virtual-authenticator
test. Native availability and successful bank authentication are separate checks.

## Session behavior

An existing bank session can be reused headlessly. When a new passkey or biometric
approval is required, the run must use its existing headed-authentication recovery
path. Passkeys do not remove the need for user verification when the bank requests
it. Preserve the connection profile and shared browser ownership throughout login.

## References

- [1Password passkey support](https://support.1password.com/save-use-passkeys/)
- [Chrome and iCloud Keychain](https://developer.chrome.com/blog/passkeys-on-icloud-keychain/)
- [Playwright extension support and sideloading limitations](https://playwright.dev/docs/chrome-extensions)
- [Chrome disables password-saving UI with enable-automation](https://chromium.googlesource.com/chromium/src/+/main/chrome/browser/password_manager/chrome_password_manager_client.cc)
