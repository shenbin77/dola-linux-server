import json
d = open("dola_cookies.json", "rb").read()
d = d.decode("utf-8-sig")
open("dola_cookies_clean.json", "w").write(d)
print("cleaned", len(d), "bytes")
