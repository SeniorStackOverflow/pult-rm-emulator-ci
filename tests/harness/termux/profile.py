"""Android-version limits used by the local Termux harness."""

PROFILES = {
    28: {
        "release": "9",
        "background": True,
        "scopedStorage": False,
        "clipboardBackground": True,
        "sms": True,
        "wirelessPairing": False,
    },
    31: {
        "release": "12",
        "background": False,
        "scopedStorage": True,
        "clipboardBackground": False,
        "sms": True,
        "wirelessPairing": True,
    },
    34: {
        "release": "14",
        "background": False,
        "scopedStorage": True,
        "clipboardBackground": False,
        "sms": False,
        "wirelessPairing": True,
    },
    35: {
        "release": "15",
        "background": False,
        "scopedStorage": True,
        "clipboardBackground": False,
        "sms": False,
        "wirelessPairing": True,
    },
}
