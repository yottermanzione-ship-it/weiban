"""Create versioned, same-origin place lists from downloaded data. No network or package installs."""
from collections import defaultdict, Counter
from pathlib import Path
import csv
import hashlib
import io
import json
import re
import subprocess
import sys
import zipfile


SOURCE = Path(sys.argv[1])
ROOT = Path(__file__).resolve().parents[1]
DEST = ROOT / 'public' / 'regions' / 'v1'
DEST.mkdir(exist_ok=True, parents=True)


def text(file):
    return (SOURCE / file).read_text(encoding='utf-8-sig')


def write(stem, value):
    target = DEST / (stem + '.json')
    target.write_text(json.dumps(value, ensure_ascii=False, separators=(',', ':')) + '\n',
                      encoding='utf-8', newline='\n')


def read_geo(stem):
    with zipfile.ZipFile(SOURCE / (stem + '.zip')) as archive:
        with archive.open(stem + '.txt') as handle:
            for line in io.TextIOWrapper(handle, encoding='utf-8'):
                yield line.rstrip('\n').split('\t')


def size(value):
    return len(value.encode('utf-16-le')) // 2


def translations(row):
    return [v for v in row[3].split(',') if 1 < len(v) <= 20 and re.fullmatch('[一-鿿·]+',v)]


cn = json.loads(text('cn-division.json'))
assert len(cn) == 31
provinces = {}
for area in cn:
    name = area['n']
    cities = []
    for item in area['ch']:
        city = item['n']
        sub = [d['n'] for d in item['ch'] if d['n'] != city]
        if area['c'] in (11, 12, 31, 50):
            if not cities:
                cities.append([name, []])
            cities[0][1].extend(sub)
        else:
            cities.append([city, sub])
    provinces[name] = cities
assert len(provinces['重庆市'][0][1]) == 37
cn_names = sorted(set(provinces) | {v for cities in provinces.values() for city, subs in cities for v in [city, *subs]})
# Use the existing lockfile's pinyin-pro for search without shipping its dictionary.
phonetic = json.loads(subprocess.check_output(['node', '-e', """
const {pinyin}=require('pinyin-pro');
const items=JSON.parse(require('node:fs').readFileSync(0,'utf8'));
process.stdout.write(JSON.stringify(items.map(x=>pinyin(x,{toneType:'none',separator:''}))));
"""], cwd=ROOT.parent / 'server', input=json.dumps(cn_names).encode()))
write('CN', {'provinces':provinces, 'pinyin':dict(zip(cn_names, phonetic))})
countries = {}
for line in text('geonames-country.txt').splitlines():
    if line and not line.startswith('#'):
        v = line.split('\t')
        if re.fullmatch('[A-Z]{2}',v[0]) and v[0] not in ('AN', 'CS', 'YU', 'TP'):
            countries[v[0]] = [v[8], v[4]]
admin = {line.split('\t')[0]:line.split('\t')[1] for line in text('geonames-admin1.txt').splitlines() if line}
hk = dict(zip('NYL NTW NTP NSK NIS HCW HWC HEA HSO KYT KSS KKC KWT KKT NKT NTM NNO NST'.split(),
              '元朗区 荃湾区 大埔区 西贡区 离岛区 中西区 湾仔区 东区 南区 油尖旺区 深水埗区 九龙城区 黄大仙区 观塘区 葵青区 屯门区 北区 沙田区'.split()))
mo = dict(zip(map(str,range(11875154,11875162)), '花地玛堂区 圣安多尼堂区 望德堂区 大堂区 风顺堂区 嘉模堂区 路氹城 圣方济各堂区'.split()))
tw = dict(zip('TPQ YUN TAO TTT TPE TNN PIF PEN NAN MIA ILA HUA HSQ HSZ KIN CYI CYQ CHA KEE LIE KHH TXG'.split(),
              '新北市 云林县 桃园市 台东县 台北市 台南市 屏东县 澎湖县 南投县 苗栗县 宜兰县 花莲县 新竹市 新竹县 金门县 嘉义市 嘉义县 彰化县 基隆市 连江县 高雄市 台中市'.split()))

sg = json.loads(text('sg-dataset'))['features']
sg_names = '宏茂桥 勿洛 碧山 文礼 武吉巴督 红山 武吉班让 武吉知马 中央集水区 樟宜 樟宜湾 蔡厝港 金文泰 市中心 芽笼 后港 裕廊东 裕廊西 加冷 林厝港 万礼 滨海东 滨海南 马林百列 博物馆区 纽顿 东北群岛 诺维娜 乌节 欧南 巴西立 巴耶利峇 先驱 榜鹅 女皇镇 里峇峇利 梧槽 实里达 三巴旺 盛港 实龙岗 新邦 新加坡河 南部群岛 海峡景 双溪加株 淡滨尼 东陵 登加 大巴窑 大士 西部群岛 西部集水区 兀兰 义顺'.split()
sg_keys = """Ang_Mo_Kio Bedok Bishan Boon_Lay Bukit_Batok Bukit_Merah Bukit_Panjang Bukit_Timah Central_Water_Catchment Changi Changi_Bay Choa_Chu_Kang Clementi Downtown_Core Geylang Hougang Jurong_East Jurong_West Kallang Lim_Chu_Kang Mandai Marina_East Marina_South Marine_Parade Museum Newton North-Eastern_Islands Novena Orchard Outram Pasir_Ris Paya_Lebar Pioneer Punggol Queenstown River_Valley Rochor Seletar Sembawang Sengkang Serangoon Simpang Singapore_River Southern_Islands Straits_View Sungei_Kadut Tampines Tanglin Tengah Toa_Payoh Tuas Western_Islands Western_Water_Catchment Woodlands Yishun""".split()
sg_areas = dict(zip([s.replace('_',' ') for s in sg_keys],sg_names, strict=True))
sg_group = {'EAST REGION':'东部','NORTH REGION':'北部','NORTH-EAST REGION':'东北部','WEST REGION':'西部','CENTRAL REGION':'中部'}
assert len(sg_areas)==len(sg)==55
my_groups = {'01':'柔佛','02':'吉打','03':'吉兰丹','04':'马六甲','05':'森美兰','06':'彭亨','07':'霹雳','08':'玻璃市','09':'槟城','11':'砂拉越','12':'雪兰莪','13':'登嘉楼','14':'吉隆坡','15':'纳闽','16':'沙巴','17':'布城'}
my_names = dict(line.split('|') for line in """Kuala Lumpur|吉隆坡
George Town|乔治市
Georgetown|乔治市
Pulau Pinang|槟城
Melaka|马六甲
Malacca|马六甲
Johor Bahru|新山
Petaling Jaya|八打灵再也
Shah Alam|莎阿南
Kota Kinabalu|亚庇
Ipoh|怡保
Kuching|古晋
Seremban|芙蓉
Klang|巴生
Subang Jaya|梳邦再也
Iskandar Puteri|依斯干达公主城
Pasir Gudang|巴西古当
Batu Pahat|峇株巴辖
Batu Kawan|峇都交湾
Muar|麻坡
Kluang|居銮
Kulai|古来
Mersing|丰盛港
Segamat|昔加末
Pontian|笨珍
Tangkak|东甲
Miri|美里
Sibu|诗巫
Bintulu|民都鲁
Sandakan|山打根
Tawau|斗湖
Putrajaya|布城
Kota Bharu|哥打巴鲁
Kuala Terengganu|瓜拉登嘉楼
Terengganu|登嘉楼
Kuantan|关丹
Alor Setar|亚罗士打
Sungai Petani|双溪大年
Kangar|加央
Labuan|纳闽
Langkawi|兰卡威
Taiping|太平
Kampar|金宝
Kajang|加影
Semenyih|士毛月
Kuala Selangor|瓜拉雪兰莪
Cheras|蕉赖
Sepang|雪邦
Ampang|安邦
Puchong|蒲种
Cyberjaya|赛城
Bayan Lepas|峇六拜
Bukit Mertajam|大山脚
Butterworth|北海
Port Dickson|波德申
Kuala Kangsar|江沙
Kuala Langat|瓜拉冷岳
Port Klang|巴生港
Cameron Highlands|金马仑高原
Genting Highlands|云顶高原
Hulu Langat|乌鲁冷岳
Gombak|鹅唛
Petaling|八打灵
Bangi|万宜
Rawang|万挠
Skudai|士姑来
Kota Tinggi|哥打丁宜
Kapit|加帛
Lahad Datu|拿笃
Semporna|仙本那
Tampin|淡边
Kulim|居林
Nilai|汝来
Kuala Pilah|瓜拉庇劳
Kuala Krai|瓜拉吉赖
Bentong|文冬
Kuala Lipis|瓜拉立卑
Temerloh|淡马鲁
Batu Gajah|华都牙也
Kuala Perlis|玻璃市港口""".splitlines())

places = defaultdict(dict)
nearby = {}
omitted = Counter()
def add(code, area, name, *aliases):
    if not name or size(name)>32 or '\n' in name:
        omitted[code] += 1
        return
    key=(area, name)
    extra=places[code].setdefault(key,[])
    for alias in aliases:
        if alias and alias not in [name,area] and alias not in extra:
            extra.append(alias)


for feat in sg:
    info=feat['properties']
    label=info['PLN_AREA_N'].title()
    add('SG',sg_group[info['REGION_N']],sg_areas[label],label)
for code, labels in [('HK',hk),('MO',mo),('TW',tw)]:
    for r in read_geo(code):
        if (code=='TW' and r[7]=='ADM2') or (code!='TW' and r[7]=='ADM1'):
            add(code,'',labels[r[11] if code=='TW' else r[10]],r[1],*translations(r))
        if code=='TW' and r[7]=='ADM3' and r[11] in tw:
            zh=translations(r)
            primary=next((z for suffix in '區市鎮鄉' for z in zh if z.endswith(suffix)),r[1])
            label=primary.translate(str.maketrans('臺區鄉鎮縣東南西北萬蘭義壢鹽長鳳橋興灣寧園員華寶樹龍烏門關頭連莊羅帶嶺濱埔岡樂雙綠馬陽場內溝澎湖圓雲林蓮豐麥島澤劉後險鎖貢廣壯復頂觀陰蘆貓線蘇黃橋獅學達瓊灣', '台区乡镇县东南西北万兰义坜盐长凤桥兴湾宁园员华宝树龙乌门关头连庄罗带岭滨埔冈乐双绿马阳场内沟澎湖圆云林莲丰麦岛泽刘后险锁贡广壮复顶观阴芦猫线苏黄桥狮学达琼湾'))
            add(code,tw[r[11]],label,r[1],*zh)
my_admin={admin['MY.'+key]: key for key in my_groups}
my_admin['Pulau Pinang']='09'
my_districts=set()
with (SOURCE/'my-districts.csv').open(encoding='utf-8-sig') as f:
    for info in csv.DictReader(f):
        if info['date'].startswith('2026-'):
            my_districts.add((info['state'].removeprefix('W.P. '),info['district'].removeprefix('W.P. ')))
assert len(my_districts)==166
for state, district in sorted(my_districts):
    add('MY',my_groups[my_admin[state]],my_names.get(district,district),district,state)
for state,name in my_admin.items():
    add('MY',my_groups[name],my_groups[name],state)
aliases={'Johor Bahru':['JB','柔佛新山','新山市'],'Kuala Lumpur':['KL','吉隆玻'],'Petaling Jaya':['PJ'],
         'George Town':['槟城','槟岛','乔治镇','Georgetown'],'Kota Kinabalu':['哥打京那巴鲁','KK'],
         'Melaka':['Malacca'],'Klang':['Kelang'],'Kuala Terengganu':['瓜登']}
cn_lookup={c.removesuffix('市'):c for cities in provinces.values() for c,_ in cities}
cn_lookup.update({c:c for c in cn_lookup.values()})
def include(row):
    name,ascii_name=row[1],row[2]
    cc,region=row[8],row[10]
    pop=int(row[14] or 0)
    if cc not in countries or cc in ('SG','HK','MO','TW'):
        return
    zh=translations(row)
    options=list(dict.fromkeys([name,ascii_name,*zh]))
    if cc=='CN':
        if row[7] in ('PPLC','PPLA','PPLA2','PPLA3'):
            city=next((cn_lookup[v] for v in zh if v in cn_lookup),None)
            if city:
                nearby.setdefault((row[4],row[5]),city)
        return
    # Keep the source's full display name. Never truncate a long place into a different name.
    canonical=next((v for v in options if v and size(v)<=32),name)
    if cc=='MY':
        if region not in my_groups:
            return
        area=my_groups[region]
        canonical=my_names.get(name,canonical)
        add(cc,area,canonical,name,ascii_name,*zh[:2],*aliases.get(name,[]))
    else:
        area=admin.get(cc+'.'+region,'')
        if name==ascii_name and zh:
            add(cc,area,canonical,*zh[:2])
        else:
            add(cc,area,canonical,ascii_name,*zh[:2])
    if pop>=80000 or row[7] in ('PPLC','PPLA') or (cc=='MY' and name in my_names):
        if size(canonical)<=32:
            nearby[(row[4],row[5])]=canonical

for row in sorted(read_geo('cities500'),key=lambda r:-int(r[14] or 0)):
    include(row)
# The full national gazetteer improves smaller settlements and suburban coverage.
for row in read_geo('MY'):
    if row[7] in ('PPL','PPLA','PPLA2','PPLX','PPLC'):
        include(row)
for code,expected in {'SG':55,'HK':18,'MO':8}.items():
    assert len(places[code])==expected
directory={}
chunks=defaultdict(dict)
for code,(continent,english) in sorted(countries.items()):
    if code=='CN':
        continue
    items=places[code]
    if not items and code in ('AQ','BV','HM','UM','TF','GS'):
        continue
    name=code if len(items)>1600 or code in ('SG','HK','MO','TW','MY') else 'part-'+(continent or 'other')
    directory[code]=[continent,english,name]
    groups=list(dict.fromkeys(g for g,_ in items))
    entries=[[place,groups.index(group),*([','.join(alt)] if alt else [])] for (group,place),alt in items.items()]
    chunks[name][code]=[groups,entries]
for name,data in chunks.items():
    write(name,data)
write('directory',directory)
write('nearby', [[round(float(a),3),round(float(b),3),name] for (a,b), name in nearby.items()])
manifest={f.name:hashlib.sha256(f.read_bytes()).hexdigest() for f in sorted(SOURCE.iterdir()) if f.is_file() and
          f.name in {'sg-dataset','cn-division.json','cn-license.txt','geonames-admin1.txt','geonames-country.txt','cities500.zip','TW.zip','HK.zip','MO.zip','MY.zip','my-districts.csv'}}
write('sources', manifest)
(DEST/'cn-license.txt').write_text(text('cn-license.txt').strip()+'\n', encoding='utf-8',newline='\n')
print('CN',len(provinces),sum(map(len,provinces.values())),sum(len(s) for c in provinces.values() for _,s in c))
print('places', sum(len(x) for x in places.values()),'directories',len(directory),'nearby',len(nearby),'omitted',sum(omitted.values()))
print('rows',{k:len(places[k]) for k in ('MY','SG','HK','TW','MO')}, 'size',sum(p.stat().st_size for p in DEST.glob('*.json')))
