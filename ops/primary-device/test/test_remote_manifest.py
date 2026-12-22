"""Both shares and links have to stay in the pinned Android task."""
import unittest
from pathlib import Path
from xml.etree import ElementTree


class ViewerManifestTest(unittest.TestCase):
    def test_external_activities_stay_in_callers_task(self):
        manifest = Path(__file__).resolve().parents[1] / "android/remote-files/AndroidManifest.xml"
        app = ElementTree.parse(manifest).find("application")
        android = "{http://schemas.android.com/apk/res/android}"
        for name, action in [(".SaveToViewer", "SEND"), (".OpenInViewer", "VIEW")]:
            with self.subTest(activity=name):
                activity = app.find(f"activity[@{android}name='{name}']")
                self.assertIsNotNone(activity)
                self.assertEqual(activity.get(android + "documentLaunchMode"), "never")
                self.assertEqual(activity.get(android + "launchMode", "standard"), "standard")
                self.assertEqual(activity.get(android + "excludeFromRecents"), "true")
                self.assertIsNotNone(activity.find(
                    f"intent-filter/action[@{android}name='android.intent.action.{action}']"
                ))


if __name__ == "__main__":
    unittest.main()
