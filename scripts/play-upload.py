#!/usr/bin/env python3
"""Upload an Android app bundle to a Google Play track with the Play Developer API.

    PLAY_SERVICE_ACCOUNT_JSON='{...}' scripts/play-upload.py --aab dist/Nexus-2.1.0-android.aab --track internal

PLAY_SERVICE_ACCOUNT_JSON is the key file of a Google Cloud service account that has been invited to the app in
Play Console (Users and permissions) with permission to release to testing tracks. Google only accepts uploads
through this API once the app exists in Play Console and its first bundle has been uploaded there by hand.

Needs Python 3 and the openssl program (to sign the sign-in request); nothing else. --check only verifies that
the credential is usable (it signs a request without sending anything).
"""
import argparse, base64, json, os, subprocess, sys, tempfile, time, urllib.error, urllib.parse, urllib.request

API = "https://androidpublisher.googleapis.com"
SCOPE = "https://www.googleapis.com/auth/androidpublisher"


def b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def signed_request(account: dict, now: int) -> str:
    """The signed sign-in request (a JWT) that Google exchanges for an hour-long access token."""
    header = b64(json.dumps({"alg": "RS256", "typ": "JWT"}).encode())
    claims = b64(json.dumps({"iss": account["client_email"], "scope": SCOPE, "aud": account["token_uri"], "iat": now, "exp": now + 3000}).encode())
    with tempfile.NamedTemporaryFile("w", suffix=".pem") as key:  # mode 0600, gone when closed
        key.write(account["private_key"])
        key.flush()
        done = subprocess.run(["openssl", "dgst", "-sha256", "-sign", key.name], input=f"{header}.{claims}".encode(), capture_output=True)
    if done.returncode != 0:
        sys.exit("The service account's private key could not be used: " + done.stderr.decode(errors="replace").strip())
    return f"{header}.{claims}.{b64(done.stdout)}"


class Refused(Exception):
    def __init__(self, status: int, text: str):
        super().__init__(f"Google Play answered {status}: {text}")
        self.status, self.text = status, text


def call(method: str, url: str, token: str = "", body=None, content_type: str = "application/json", timeout: int = 120):
    data = body if isinstance(body, (bytes, type(None))) else json.dumps(body).encode()
    req = urllib.request.Request(url, data=data, method=method)
    if token:
        req.add_header("Authorization", "Bearer " + token)
    if data is not None:
        req.add_header("Content-Type", content_type)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            return json.loads(res.read() or b"{}")
    except urllib.error.HTTPError as e:
        text = e.read().decode(errors="replace")
        try:
            text = json.loads(text)["error"]["message"]
        except Exception:
            pass
        raise Refused(e.code, text) from None


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--aab", help="the signed app bundle")
    ap.add_argument("--package", default="com.nexus.terminal")
    ap.add_argument("--track", default="internal", help="internal, alpha (closed testing), beta (open testing) or production")
    ap.add_argument("--name", default="", help="release name shown in Play Console (default: Play uses the version name)")
    ap.add_argument("--notes", default="", help="what's new, shown to testers (en-US, at most 500 characters)")
    ap.add_argument("--check", action="store_true", help="only verify the credential; send nothing")
    args = ap.parse_args()

    raw = os.environ.get("PLAY_SERVICE_ACCOUNT_JSON", "").strip()
    if not raw:
        sys.exit("Set PLAY_SERVICE_ACCOUNT_JSON to the service account's key file (the JSON text)")
    try:
        account = json.loads(raw)
        if account.get("type") != "service_account" or not all(account.get(k) for k in ("client_email", "private_key", "token_uri")):
            raise ValueError
    except ValueError:
        sys.exit("PLAY_SERVICE_ACCOUNT_JSON is not a service account key file")
    if not account["token_uri"].startswith("https://oauth2.googleapis.com/"):
        sys.exit("Unexpected sign-in address in the service account key")
    assertion = signed_request(account, int(time.time()))
    if args.check:
        print(f"The key for {account['client_email']} is usable")
        return
    if not args.aab or not os.path.isfile(args.aab):
        sys.exit("--aab must name the app bundle to upload")

    form = urllib.parse.urlencode({"grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer", "assertion": assertion}).encode()
    token = call("POST", account["token_uri"], body=form, content_type="application/x-www-form-urlencoded")["access_token"]
    app = f"{API}/androidpublisher/v3/applications/{urllib.parse.quote(args.package)}"
    edit = call("POST", f"{app}/edits", token, {})["id"]
    with open(args.aab, "rb") as f:
        bundle = call("POST", f"{API}/upload/androidpublisher/v3/applications/{urllib.parse.quote(args.package)}/edits/{edit}/bundles?uploadType=media",
                      token, f.read(), "application/octet-stream", timeout=900)
    code = bundle["versionCode"]
    print(f"Uploaded {os.path.basename(args.aab)} as version code {code}")

    def release(status: str) -> None:
        rel = {"versionCodes": [str(code)], "status": status}
        if args.name:
            rel["name"] = args.name
        if args.notes:
            rel["releaseNotes"] = [{"language": "en-US", "text": args.notes[:500]}]
        call("PUT", f"{app}/edits/{edit}/tracks/{urllib.parse.quote(args.track)}", token, {"track": args.track, "releases": [rel]})
        call("POST", f"{app}/edits/{edit}:commit", token)

    try:
        release("completed")
        print(f"Released to the {args.track} track")
    except Refused as e:
        # An app that has never been published only takes draft releases: someone rolls it out in Play Console.
        if e.status != 400 or "draft" not in e.text.lower():
            raise
        release("draft")
        print(f"Saved as a draft release on the {args.track} track (the app is not published yet): roll it out in Play Console")


if __name__ == "__main__":
    try:
        main()
    except Refused as e:
        sys.exit(str(e))
