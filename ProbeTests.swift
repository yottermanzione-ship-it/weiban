import XCTest
import Foundation

final class ProbeTests: XCTestCase {
    let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
    let board = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    let webapp = XCUIApplication(bundleIdentifier: "com.apple.webapp")
    let settings = XCUIApplication(bundleIdentifier: "com.apple.Preferences")
    var savedTitle="TopProbe"
    lazy var out = FileManager.default.temporaryDirectory.appendingPathComponent("probe-evidence")
    func record(_ name: String) {
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let snap = XCUIScreen.main.screenshot()
        try? snap.pngRepresentation.write(to: out.appendingPathComponent(name+".png"))
        let item = XCTAttachment(screenshot: snap); item.name = name; item.lifetime = .keepAlways
        add(item)
        let hier = [("safari",safari),("board",board),("webapp",webapp),("settings",settings)].filter { $0.1.state == .runningForeground }.map { $0.0+"\n"+$0.1.debugDescription }.joined(separator:"\n")
        try? hier.write(to: out.appendingPathComponent(name+".txt"), atomically:true, encoding:.utf8)
        print("STEP["+name+"] "+String(hier.prefix(6000)))
    }
    func tap(_ app: XCUIApplication, _ names: [String]) -> Bool {
        guard app.state == .runningForeground else { return false }
        let match=NSCompoundPredicate(orPredicateWithSubpredicates:names.map {NSPredicate(format:"label ==[c] %@ OR identifier ==[c] %@",$0,$0)})
        let options=app.descendants(matching:.any).matching(match).allElementsBoundByIndex
        for e in options where e.isEnabled && e.isHittable {
            e.tap()
            return true
        }
        return false
    }
    func contains(_ app:XCUIApplication, _ name:String) -> XCUIElement {
        app.descendants(matching:.any).matching(NSPredicate(format:"label CONTAINS[c] %@ OR identifier CONTAINS[c] %@",name,name)).firstMatch
    }
    func swipeInside(_ app:XCUIApplication) {
        let from=app.coordinate(withNormalizedOffset:CGVector(dx:0.53,dy:0.86))
        from.press(forDuration:0.08,thenDragTo:app.coordinate(withNormalizedOffset:CGVector(dx:0.53,dy:0.40)))
    }
    func waitForFixture(_ seconds: Int) -> Bool {
        let deadline=Date().addingTimeInterval(Double(seconds))
        let url=URL(string:"http://127.0.0.1:8123/health")!
        while Date()<deadline {
            let response=(try? String(contentsOf:url,encoding:.utf8)) ?? ""
            if response=="ready" && contains(safari,"SAFARI gray").exists {return true}
            sleep(2)
        }
        return false
    }
    func testHomeScreen() throws {
        continueAfterFailure=false
        XCUIDevice.shared.orientation = .portrait
        safari.activate()
        sleep(2)
        record("01-safari")
        for _ in 0..<3 {
            if !tap(safari,["Continue","Start Browsing","Not Now","Done"]) {break}
            sleep(1)
        }
        // simctl opens the URL before tests. Re-open from the host once onboarding is gone.
        let url=URL(string:"http://127.0.0.1:8123/reopen")!
        _ = try? Data(contentsOf:url)
        sleep(2)
        record("02-browser")
        if !waitForFixture(90) {
            let address=safari.textFields.matching(NSPredicate(format:"label CONTAINS[c] 'address' OR identifier CONTAINS[c] 'URL'")).firstMatch
            if address.exists && address.isHittable {
                address.tap()
                address.typeText("https://127.0.0.1:8443/probe\n")
                sleep(2)
                record("02b-after-address")
            }
        }
        XCTAssertTrue(waitForFixture(100),"Safari must paint the synthetic page before opening its menu")
        record("02c-fixture-live")
        _=tap(safari,["Dismiss Tip","Close Tip","Dismiss alert"])
        if safari.popovers.firstMatch.exists { _=tap(safari,["Close","dismiss popup","xmark.circle.fill"]) }
        if !tap(safari,["Share","Share…","Share..."]) {
            let menu=tap(safari,["More","More Menu","More Options","Page Menu","PageMenuButton","MoreMenuButton","TabBarMoreButton","ToolbarMoreButton"])
            sleep(1)
            record("03-browser-menu")
            var sharing=menu && tap(safari,["Share","Share…","Share...","ShareMenuItem","ShareButton","Share Page","Share This Page"])
            if !sharing {
                let e=contains(safari,"Share")
                if e.exists && e.isHittable {e.tap(); sharing=true}
            }
            if !sharing && tap(safari,["Tab Actions"]) {
                sleep(1); record("03a-tab-actions")
                sharing=tap(safari,["Share","Share…","Share...","Share Tab","Share Page"])
            }
            if !sharing {
                safari.coordinate(withNormalizedOffset:CGVector(dx:0.05,dy:0.32)).tap()
                sleep(1)
                let link=safari.links["Share this test page"].firstMatch
                if link.exists && link.isHittable {
                    link.press(forDuration:1.2);sleep(1);record("03b-link-actions")
                    sharing=tap(safari,["Share","Share…","Share...","Share Link","Share Link…"])
                }
            }
            if !sharing {
                safari.coordinate(withNormalizedOffset:CGVector(dx:0.05,dy:0.32)).tap()
                sleep(1)
                sharing=tap(safari,["Open native share sheet"])
            }
            XCTAssertTrue(sharing,"Couldn't open Safari's native share sheet")
        }
        sleep(2)
        record("04-share")
        var found=false
        for _ in 0..<4 {
            for app in [safari,board] where app.state == .runningForeground {
                if tap(app,["Add to Home Screen","Add to Home Screen…"]) {found=true;break}
                let e=contains(app,"Add to Home Screen")
                if e.exists && e.isHittable {e.tap();found=true;break}
            }
            if found {break}
            if !tap(safari,["View More","More Actions"]) {swipeInside(safari)}
        }
        XCTAssertTrue(found,"Couldn't find Add to Home Screen")
        sleep(2)
        record("05-add")
        let addView=safari.descendants(matching:.any).matching(identifier:"AddToHomeScreenView").firstMatch
        let addBar=safari.navigationBars.matching(NSPredicate(format:"identifier CONTAINS[c] 'Home Screen' OR label CONTAINS[c] 'Home Screen'")).firstMatch
        // The system presents an empty sheet and a disabled button while it fetches the install metadata.
        var addButton:XCUIElement?
        let addDeadline=Date().addingTimeInterval(150)
        while Date()<addDeadline {
            let candidates=[addView.buttons["Add"].firstMatch,addBar.buttons["Add"].firstMatch]
            if let button=candidates.first(where: {$0.exists && $0.isEnabled && $0.isHittable}) {addButton=button;break}
            sleep(2)
        }
        record("05b-ready")
        let add=try XCTUnwrap(addButton,"Apple's Add to Home Screen button did not finish loading")
        for app in [safari,board] where app.state == .runningForeground {
            let toggle=app.switches.matching(NSPredicate(format:"label CONTAINS[c] %@", "Open as Web App")).firstMatch
            if toggle.exists && toggle.isHittable && (toggle.value as? String)=="0" {toggle.tap()}
        }
        add.tap()
        var dismissed=false
        let saved=URL(string:"http://127.0.0.1:8123/saved")!
        for _ in 0..<50 {
            let title=(try? String(contentsOf:saved,encoding:.utf8)) ?? ""
            if !title.isEmpty {savedTitle=title;dismissed=true;break}
            if !addView.exists && !addBar.exists {dismissed=true;break}
            sleep(1)
        }
        record("05c-added")
        XCTAssertTrue(dismissed,"System Add confirmation sheet stayed open")
        openSavedIcon()
    }
    func testManagedClip() throws {
        continueAfterFailure=false
        XCUIDevice.shared.orientation = .portrait
        safari.activate()
        let url=URL(string:"http://127.0.0.1:8123/openprofile")!
        _=try? Data(contentsOf:url)
        var downloaded=false
        for _ in 0..<20 {
            if tap(safari,["Allow","Download"]) || tap(board,["Allow","Download"]) {downloaded=true;break}
            if contains(safari,"Profile Downloaded").exists {downloaded=true;break}
            sleep(2)
        }
        record("profile-01-download")
        if downloaded {
            sleep(1);_=tap(safari,["Close","Done"]);_=tap(board,["Close","Done"])
        }
        settings.activate();sleep(2)
        record("profile-02-settings")
        var opened=tap(settings,["Profile Downloaded","Downloaded Profile","TopProbe local fixture"])
        if !opened {
            let general=contains(settings,"General")
            if general.exists && general.isHittable {general.tap();sleep(1)}
            for _ in 0..<4 {
                let vpn=contains(settings,"VPN & Device Management")
                if vpn.exists && vpn.isHittable {vpn.tap();sleep(1);break}
                swipeInside(settings)
            }
            record("profile-03-management")
            let name=contains(settings,"TopProbe local fixture")
            if name.exists && name.isHittable {name.tap();opened=true}
        }
        XCTAssertTrue(opened,"No downloaded local fixture profile in Simulator Settings")
        sleep(1);record("profile-04-details")
        var finished=false
        let saved=URL(string:"http://127.0.0.1:8123/saved")!
        let deadline=Date().addingTimeInterval(100)
        var clicks=0
        while Date()<deadline {
            let title=(try? String(contentsOf:saved,encoding:.utf8)) ?? ""
            let success=settings.navigationBars["Profile Installed"].exists || settings.staticTexts["Profile Installed"].exists || settings.buttons["Remove Profile"].exists
            if success || !title.isEmpty {if !title.isEmpty {savedTitle=title};finished=true;break}
            let choices=[settings.alerts.buttons["Install"].firstMatch,settings.sheets.buttons["Install"].firstMatch,settings.navigationBars.buttons["Install"].firstMatch,settings.buttons["Install"].firstMatch]
            if let action=choices.first(where: {$0.exists && $0.isEnabled && $0.isHittable}) {
                action.tap();clicks+=1;sleep(2)
                if clicks<5 {record("profile-04b-confirm-"+String(clicks))}
            } else {sleep(1)}
        }
        record("profile-05-installed")
        XCTAssertTrue(finished,"Settings must confirm this fixture was installed before opening Home")
        _=tap(settings,["Done"])
        openSavedIcon()
    }
    func openSavedIcon() {
        // SpringBoard reports runningForeground even behind Safari and the confirmation sheet.
        XCUIDevice.shared.press(.home)
        sleep(1)
        record("06-springboard")
        var opened=false
        for i in 0..<8 {
            let icon=board.icons.matching(NSPredicate(format:"label BEGINSWITH[c] %@ OR identifier BEGINSWITH[c] %@ OR label BEGINSWITH[c] %@",savedTitle,savedTitle,"TopProbe")).firstMatch
            if icon.exists && icon.isHittable {icon.tap(); opened=true; break}
            if i<3 {board.swipeRight()} else {board.swipeLeft()}
        }
        if !opened {
            XCUIDevice.shared.press(.home)
            board.swipeDown()
            sleep(1)
            let search=board.searchFields.firstMatch
            if search.exists && search.isHittable {
                search.tap();search.typeText(savedTitle);sleep(2)
                record("06b-spotlight")
                opened=tap(board,[savedTitle,"TopProbe"])
            }
        }
        XCTAssertTrue(opened,"Installed icon wasn't found on Home Screen")
        sleep(2)
        record("07-installed")
        // The host steps through a fixed sequence only after navigator.standalone is true.
        sleep(90)
        record("08-final")
    }
}
