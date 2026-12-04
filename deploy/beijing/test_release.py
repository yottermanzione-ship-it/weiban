import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("beijing_release", Path(__file__).with_name("apply-release.py"))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


def image_archive(commit, index_platforms=()):
    members, legacy, index, ids = {}, [], [], {}

    def add_blob(data, media_type):
        digest = "sha256:"+hashlib.sha256(data).hexdigest()
        members[release.blob(digest)] = data
        return {"digest": digest, "mediaType": media_type, "size": len(data)}

    for role in release.ROLES:
        layer = add_blob(role.encode(), "application/vnd.oci.image.layer.v1.tar")
        cfg = add_blob(json.dumps({"os": "linux", "architecture": "amd64",
                                   "config": {"Labels": {release.REVISION: commit}},
                                   "rootfs": {"diff_ids": [layer["digest"]]}}).encode(),
                       "application/vnd.oci.image.config.v1+json")
        media_type = "application/vnd.oci.image.manifest.v1+json"
        manifest = add_blob(json.dumps({"schemaVersion": 2, "mediaType": media_type,
                                        "config": cfg, "layers": [layer]}).encode(), media_type)
        ids[role] = cfg["digest"]
        legacy.append({"Config": release.blob(cfg["digest"]), "RepoTags": None,
                       "Layers": [release.blob(layer["digest"])]})
        if role == "app":
            if index_platforms:
                index_type = "application/vnd.oci.image.index.v1+json"
                variants = [dict(manifest, platform={"os": "linux", "architecture": arch})
                            for arch in index_platforms]
                manifest = add_blob(json.dumps({"schemaVersion": 2, "mediaType": index_type,
                                                "manifests": variants}).encode(), index_type)
                ids[role] = manifest["digest"]
            index.append(manifest)

    stream = io.BytesIO()
    members["index.json"] = json.dumps({"schemaVersion": 2, "manifests": index}).encode()
    members["manifest.json"] = json.dumps(legacy).encode()
    members["oci-layout"] = b'{"imageLayoutVersion":"1.0.0"}'
    with tarfile.open(fileobj=stream, mode="w:") as archive:
        for name, data in members.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
    return stream.getvalue(), ids


class ReleaseTest(unittest.TestCase):
    def test_update_keeps_database_selection(self):
        initial = b"PROD_PG=pg:live\nPROD_APP=app:before\nPROD_EDGE=edge:before\n"
        out = release.update_env(initial, {"PROD_APP":"app:next", "PROD_EDGE":"edge:next"})
        self.assertEqual(out, b"PROD_PG=pg:live\nPROD_APP=app:next\nPROD_EDGE=edge:next\n")
        with self.assertRaises(ValueError):
            release.update_env(initial+b"PROD_APP=duplicate\n", {"PROD_APP":"app:next"})

    def test_untagged_export_recovers_both_oci_manifests_without_changing_blobs(self):
        commit = "a"*40
        raw, ids = image_archive(commit)
        rebuilt = io.BytesIO()
        with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as original:
            images = release.release_images(original, dict(ids, commit=commit))
            release.write_named_archive(original, rebuilt, images)
            rebuilt.seek(0)
            with tarfile.open(fileobj=rebuilt, mode="r:") as named:
                index = json.load(named.extractfile("index.json"))["manifests"]
                legacy = json.load(named.extractfile("manifest.json"))
                self.assertEqual(len(index), 2)
                self.assertEqual(len(legacy), 2)
                for desc, item, image in zip(index, legacy, images.values()):
                    self.assertEqual(desc["digest"], image["descriptor"]["digest"])
                    self.assertEqual(desc["annotations"]["io.containerd.image.name"], "docker.io/"+image["tag"])
                    self.assertEqual(item["RepoTags"], [image["tag"]])
                    self.assertEqual(item["Config"], release.blob(image["config"]))
                for name in named.getnames():
                    if name.startswith("blobs/"):
                        self.assertEqual(named.extractfile(name).read(), original.extractfile(name).read())
            with self.assertRaisesRegex(ValueError, "revision or platform"):
                release.release_images(original, dict(ids, commit="b"*40))
            with self.assertRaisesRegex(ValueError, "distinct app and edge"):
                release.release_images(original, dict(ids, commit=commit, edge="sha256:"+"0"*64))

    def test_running_images_require_the_expected_content_on_both_stores(self):
        commit = "a"*40
        raw, ids = image_archive(commit)
        with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as original:
            images = release.release_images(original, dict(ids, commit=commit))
        for uses_descriptor in (False, True):
            image_ids = {service: (images[role]["descriptor"]["digest"] if uses_descriptor else
                                   images[role]["config"]) for role, service in release.ROLES.items()}
            by_id = {image_ids[service]: images[role] for role, service in release.ROLES.items()}

            def docker(*args, **kwargs):
                image = by_id[args[-1]]
                return json.dumps({"Id": args[-1], "Descriptor": image["descriptor"] if uses_descriptor else None,
                                   "Config": {"Labels": {release.REVISION: commit}}, "Os": "linux",
                                   "Architecture": "amd64", "RootFS": {"Layers": image["diff_ids"]}})

            with patch.object(release, "docker", docker), patch.object(
                    release, "service_image", side_effect=lambda _, service: image_ids[service]):
                release.verify_running(Path("images.env"), images, commit)
                app = images["app"]
                edge = images["edge"]
                by_id[image_ids["app"]] = dict(app, diff_ids=edge["diff_ids"])
                with self.assertRaisesRegex(ValueError, "Unexpected image content for .*app"):
                    release.verify_running(Path("images.env"), images, commit)
                image_ids["app"] = image_ids["caddy"]
                with self.assertRaisesRegex(ValueError, "Unexpected running image for app"):
                    release.verify_running(Path("images.env"), images, commit)

    def test_builder_index_id_resolves_only_one_linux_amd64_manifest(self):
        commit = "a"*40
        raw, ids = image_archive(commit, ("unknown", "amd64"))
        with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as original:
            app = release.release_images(original, dict(ids, commit=commit))["app"]
            self.assertEqual(app["index"], ids["app"])
            self.assertNotEqual(app["descriptor"]["digest"], ids["app"])
        raw, ids = image_archive(commit, ("amd64", "amd64"))
        with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as original:
            with self.assertRaisesRegex(ValueError, "unambiguous linux/amd64"):
                release.release_images(original, dict(ids, commit=commit))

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
                archive=package/"images.tar"; raw, ids = image_archive(new); archive.write_bytes(raw)
                config={"version":1,"migrations":schema,"previous":old,"commit":new,**ids,"archiveSha256":release.sha(archive)}
                (package/"release.json").write_text(json.dumps(config))
                expected=release.sha(package/"release.json")
                calls=[]
                def compose(env,*args,**kw):
                    calls.append((env.name,args))
                # An earlier installer already staged the byte-identical release.
                state = root/"releases"/new
                state.mkdir(parents=True)
                (state/"manifest.sha256").write_text(expected)
                (state/"before.env").write_bytes((proj/"images.env").read_bytes())
                with patch.multiple(release,ROOT=root,PROJECT=proj,RECEIPT=record,compose=compose,
                                    load_images=lambda *_: None, verify_image=lambda *_: None,
                                    verify_running=lambda *_: None), \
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
