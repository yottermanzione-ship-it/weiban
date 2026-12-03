import XCTest
import Foundation

final class ProbeTests: XCTestCase {
    let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
    let board = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    let webapp = XCUIApplication(bundleIdentifier: "com.apple.webapp")
    lazy var out = FileManager.default.temporaryDirectory.appendingPathComponent("probe-evidence")
    func record(_ name: String) {
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let snap = XCUIScreen.main.screenshot()
        try? snap.pngRepresentation.write(to: out.appendingPathComponent(name+".png"))
        let item = XCTAttachment(screenshot: snap); item.name = name; item.lifetime = .keepAlways
        add(item)
        let hier = [("safari",safari),("board",board),("webapp",webapp)].filter { $0.1.state == .runningForeground }.map { $0.0+"\n"+$0.1.debugDescription }.joined(separator:"\n")
        try? hier.write(to: out.appendingPathComponent(name+".txt"), atomically:true, encoding:.utf8)
        print("STEP["+name+"] "+String(hier.prefix(6000)))
    }
    func tap(_ app: XCUIApplication, _ names: [String]) -> Bool {
        guard app.state == .runningForeground else { return false }
        let match=NSCompoundPredicate(orPredicateWithSubpredicates:names.map {NSPredicate(format:"label ==[c] %@ OR identifier ==[c] %@",$0,$0)})
        let options=app.descendants(matching:.any).matching(match).allElementsBoundByIndex
        for e in options where e.isHittable {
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
        let url=URL(string:"http://localhost:8123/reopen")!
        _ = try? Data(contentsOf:url)
        sleep(2)
        record("02-browser")
        if !contains(safari,"SAFARI gray").exists {
            let address=safari.textFields.matching(NSPredicate(format:"label CONTAINS[c] 'address' OR identifier CONTAINS[c] 'URL'")).firstMatch
            if address.exists && address.isHittable {
                address.tap()
                address.typeText("http://localhost:8123/probe\n")
                sleep(2)
                record("02b-after-address")
            }
        }
        _=tap(safari,["Dismiss Tip","Close Tip"])
        if !tap(safari,["Share","Share…","Share..."]) {
            XCTAssertTrue(tap(safari,["More","More Menu","More Options","Page Menu","PageMenuButton","TabBarMoreButton","ToolbarMoreButton"]), "Couldn't open browser's sharing menu")
            sleep(1)
            record("03-browser-menu")
            XCTAssertTrue(tap(safari,["Share","Share…","Share..."]), "Couldn't open share sheet")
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
        for app in [safari,board] where app.state == .runningForeground {
            let toggle=app.switches.matching(NSPredicate(format:"label CONTAINS[c] %@", "Open as Web App")).firstMatch
            if toggle.exists && toggle.isHittable && (toggle.value as? String)=="0" {toggle.tap()}
        }
        XCTAssertTrue(tap(safari,["Add"]) || tap(board,["Add"]),"Couldn't confirm Add")
        sleep(2)
        XCUIDevice.shared.press(.home)
        sleep(1)
        record("06-springboard")
        var opened=false
        for _ in 0..<5 {
            let icon=board.icons.matching(NSPredicate(format:"label BEGINSWITH[c] %@ OR identifier BEGINSWITH[c] %@","TopProbe","TopProbe")).firstMatch
            if icon.exists && icon.isHittable {icon.tap(); opened=true; break}
            board.swipeLeft()
        }
        XCTAssertTrue(opened,"Installed icon wasn't found on Home Screen")
        sleep(2)
        record("07-installed")
        // The host steps through a fixed sequence only after navigator.standalone is true.
        sleep(90)
        record("08-final")
    }
}
