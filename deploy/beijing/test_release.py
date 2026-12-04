import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("beijing_release", Path(__file__).with_name("apply-release.py"))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class ReleaseTest(unittest.TestCase):
    def test_update_keeps_database_selection(self):
        initial = b"PROD_PG=pg:live\nPROD_APP=app:before\nPROD_EDGE=edge:before\n"
        out = release.update_env(initial, {"PROD_APP":"app:next", "PROD_EDGE":"edge:next"})
        self.assertEqual(out, b"PROD_PG=pg:live\nPROD_APP=app:next\nPROD_EDGE=edge:next\n")
        with self.assertRaises(ValueError):
            release.update_env(initial+b"PROD_APP=duplicate\n", {"PROD_APP":"app:next"})

    @unittest.skipUnless(os.geteuid() == 0, "Run under the isolated test runner as root")
    def test_release_reverts_images_on_health_failure_but_not_after_schema_changes(self):
        for schema in (False, True):
            with self.subTest(schema=schema), tempfile.TemporaryDirectory() as tmp:
                root=Path(tmp); proj=root/"project"; proj.mkdir()
                record=root/"public-release"
                old, new="a"*40,"b"*40
                record.write_text("sourceCommit="+old+"\n")
                (root/"ownership-claimed").touch(); (root/"records").mkdir(); (root/"records/active").touch()
                (proj/"images.env").write_text("PROD_APP=oldapp\nPROD_EDGE=oldedge\nPROD_PG=db\n")
                package=root/"package"; package.mkdir(mode=0o700)
                archive=package/"images.tar"; archive.write_bytes(b"test fixture")
                config={"version":1,"migrations":schema,"previous":old,"commit":new,"app":"sha256:"+"1"*64,"edge":"sha256:"+"2"*64,"archiveSha256":release.sha(archive)}
                (package/"release.json").write_text(json.dumps(config))
                expected=release.sha(package/"release.json")
                calls=[]
                def compose(env,*args,**kw):
                    calls.append((env.name,args))
                def docker(*args,**kw):
                    if args[:2] == ("image","inspect"):
                        return new
                def service_image(env,service):
                    return config["edge" if service=="caddy" else "app"]
                with patch.multiple(release,ROOT=root,PROJECT=proj,RECEIPT=record,compose=compose,
                                    docker=docker,service_image=service_image), \
                        patch.object(release,"latest_backup",return_value=root), \
                        patch.object(release.subprocess,"run"), \
                        patch.object(release,"verify_health",side_effect=[None,ValueError("offline"),None]):
                    with self.assertRaisesRegex(ValueError,"offline"):
                        release.apply(package,expected,False)
                self.assertEqual(record.read_text(),"sourceCommit="+old+"\n")
                self.assertIn("PROD_APP=oldapp",(proj/"images.env").read_text())
                self.assertEqual(any(env=="before.env" and args[0]=="up" for env,args in calls),not schema)
                self.assertEqual(any("migrate" in args for _,args in calls),schema)
                with patch.multiple(release,ROOT=root,PROJECT=proj,RECEIPT=record):
                    archive.write_bytes(b"changed")
                    with self.assertRaisesRegex(ValueError,"archive SHA256"):
                        release.apply(package,expected,True)


if __name__=="__main__":
    unittest.main()
