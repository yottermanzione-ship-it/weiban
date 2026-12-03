import plistlib
from pathlib import Path

root = Path('Probe.xcodeproj')
schemes = root / 'xcshareddata/xcschemes'
schemes.mkdir(parents=True, exist_ok=True)
objects = {}
def key(i): return f'{i:024X}'
def put(i, isa, **fields):
    objects[key(i)] = dict(isa=isa, **fields)
    return key(i)

base = dict(SDKROOT='iphoneos', IPHONEOS_DEPLOYMENT_TARGET='17.0', SWIFT_VERSION='5.0',
            CLANG_ENABLE_MODULES='YES', TARGETED_DEVICE_FAMILY='1', SWIFT_OPTIMIZATION_LEVEL='-Onone')
def cfg(i, settings):
    a = put(i+1, 'XCBuildConfiguration', name='Debug', buildSettings=settings)
    b = put(i+2, 'XCBuildConfiguration', name='Release', buildSettings=settings)
    return put(i, 'XCConfigurationList', buildConfigurations=[a,b],
               defaultConfigurationIsVisible=0, defaultConfigurationName='Debug')
cfg(10, base)
target_ids = []
products = []
sources = []
for index, (name, source, bundle, productType, fileType, ext) in enumerate([
    ('Fixture','Fixture.swift','test.weiban.publicfixture','application','wrapper.application','.app'),
    ('ProbeTests','ProbeTests.swift','test.weiban.publicfixture.uitests','bundle.ui-testing','wrapper.cfbundle','.xctest')]):
    i = 100 + index*100
    sr = put(i+1, 'PBXFileReference', lastKnownFileType='sourcecode.swift', path=source, sourceTree='<group>')
    prod = put(i+2, 'PBXFileReference', explicitFileType=fileType, path=name+ext, sourceTree='BUILT_PRODUCTS_DIR')
    sources.append(sr); products.append(prod)
    blob = put(i+3,'PBXBuildFile',fileRef=sr)
    phases = []
    for seq, (isa, files) in enumerate([('PBXSourcesBuildPhase',[blob]),('PBXFrameworksBuildPhase',[]),('PBXResourcesBuildPhase',[])]):
        phases.append(put(i+4+seq,isa,buildActionMask=2147483647,files=files,runOnlyForDeploymentPostprocessing=0))
    settings=dict(PRODUCT_BUNDLE_IDENTIFIER=bundle, PRODUCT_NAME='$(TARGET_NAME)', GENERATE_INFOPLIST_FILE='YES', CODE_SIGN_STYLE='Automatic', MARKETING_VERSION='1.0', CURRENT_PROJECT_VERSION='1', LD_RUNPATH_SEARCH_PATHS=['$(inherited)','@executable_path/Frameworks','@loader_path/Frameworks'])
    if index==1: settings.update(TEST_TARGET_NAME='Fixture', ENABLE_TESTING_SEARCH_PATHS='YES')
    else: settings.update(INFOPLIST_KEY_UILaunchScreen_Generation='YES')
    conf = cfg(i+10,settings)
    target_ids.append(put(i, 'PBXNativeTarget', buildConfigurationList=conf, buildPhases=phases, buildRules=[], dependencies=[key(400)] if index else [], name=name, productName=name, productReference=prod, productType='com.apple.product-type.'+productType))
products_group = put(21,'PBXGroup',children=products,name='Products',sourceTree='<group>')
group = put(20,'PBXGroup',children=sources+[products_group],sourceTree='<group>')
proxy = put(401,'PBXContainerItemProxy',containerPortal=key(1),proxyType=1,remoteGlobalIDString=target_ids[0],remoteInfo='Fixture')
put(400,'PBXTargetDependency',target=target_ids[0],targetProxy=proxy)
put(1,'PBXProject',attributes={'LastSwiftUpdateCheck':'2600','LastUpgradeCheck':'2600','TargetAttributes':{target_ids[1]:{'TestTargetID':target_ids[0]}}},buildConfigurationList=key(10),compatibilityVersion='Xcode 14.0',developmentRegion='en',hasScannedForEncodings=0,knownRegions=['en','Base'],mainGroup=group,productRefGroup=products_group,projectDirPath='',projectRoot='',targets=target_ids)
def xcode_strings(value):
    if isinstance(value,dict): return {k:xcode_strings(v) for k,v in value.items()}
    if isinstance(value,list): return [xcode_strings(v) for v in value]
    return str(value)
(root/'project.pbxproj').write_bytes(plistlib.dumps(xcode_strings(dict(archiveVersion=1,classes={},objectVersion=56,objects=objects,rootObject=key(1)))))
def ref(i,n,e):
    return f'<BuildableReference BuildableIdentifier="primary" BlueprintIdentifier="{key(i)}" BuildableName="{n}{e}" BlueprintName="{n}" ReferencedContainer="container:Probe.xcodeproj"/>'
host=ref(100,'Fixture','.app')
test=ref(200,'ProbeTests','.xctest')
(schemes/'Fixture.xcscheme').write_text(f'''<?xml version="1.0" encoding="UTF-8"?><Scheme LastUpgradeVersion="2600" version="1.7">
<BuildAction parallelizeBuildables="YES" buildImplicitDependencies="YES"><BuildActionEntries>
<BuildActionEntry buildForTesting="YES" buildForRunning="YES" buildForProfiling="YES" buildForArchiving="YES" buildForAnalyzing="YES">{host}</BuildActionEntry>
<BuildActionEntry buildForTesting="YES" buildForRunning="NO" buildForProfiling="NO" buildForArchiving="NO" buildForAnalyzing="NO">{test}</BuildActionEntry>
</BuildActionEntries></BuildAction>
<TestAction buildConfiguration="Debug" selectedDebuggerIdentifier="Xcode.DebuggerFoundation.Debugger.LLDB" selectedLauncherIdentifier="Xcode.DebuggerFoundation.Launcher.LLDB" shouldUseLaunchSchemeArgsEnv="YES"><Testables><TestableReference skipped="NO">{test}</TestableReference></Testables></TestAction>
<LaunchAction buildConfiguration="Debug" selectedDebuggerIdentifier="Xcode.DebuggerFoundation.Debugger.LLDB" selectedLauncherIdentifier="Xcode.DebuggerFoundation.Launcher.LLDB"><BuildableProductRunnable runnableDebuggingMode="0">{host}</BuildableProductRunnable></LaunchAction>
<ProfileAction buildConfiguration="Release"/><AnalyzeAction buildConfiguration="Debug"/><ArchiveAction buildConfiguration="Release" revealArchiveInOrganizer="YES"/></Scheme>''')
