# Data safety form: draft answers

These follow how the app behaves in this repository (see `privacy-policy.md`). Google holds the developer account
owner responsible for the form, so check each answer against Google's current definitions before submitting.

| Question | Answer | Why |
| --- | --- | --- |
| Does your app collect or share any of the required user data types? | **No** | Nothing is sent to the developer or to a third party on the developer's behalf. Data goes only from the user to machines and services the user sets up (their own SSH hosts, their Tailscale account, a notification topic they enter). Check this against Google's wording on user-initiated transfers. |
| Is all of the user data collected by your app encrypted in transit? | Not asked when the answer above is No | For reference: SSH and HTTPS are encrypted. A notification address may be `http://` if the user types one. |
| Do you provide a way for users to request that their data is deleted? | Not asked when the answer above is No | There is no account. Uninstalling removes everything on the device. |
| Does the app create accounts? | **No** | |
| Ads | **No ads** | |
| App access | **All functionality is available without special access** | A reviewer needs an SSH machine to see more than the local shell: consider giving Google a throwaway test host in the "App access" notes. |
| Target audience | **18 and over** | An administration tool. |
| Government, financial, health, news app | **No** to each | |

Permissions declared: `android.permission.INTERNET` only.

If the app later gains crash reporting, analytics or an account, this form and the privacy policy have to change
first.
