import copy
import json
from pathlib import Path
import tempfile
import unittest
import zipfile
import xml.etree.ElementTree as ET
from export_xlsx import export, make_sheets, NS


def fixture():
    return {'scope':{'chatEndTime':1800000000000},
            'acceptance':{'complete_for_saved_scope':True,'expected':1,'complete':1},
            'records':[{'order_id':'1234567890123456789','after_sale_id':'987654321098765432',
                'buyer_key':'fictional-key','source_page':1,'warnings':[],
                'aftersale':{'refund_amount':12345,'apply_time':1700000000,'goods':[
                    {'name':'测试商品甲','pay_amount':10000,'quantity':1},
                    {'name':'测试商品乙','pay_amount':2345,'quantity':1}]},
                'profile':{'nickname':'虚构买家','store_purchase_count':1,'return_rate':'50%',
                    'store_spend_yuan':123.45,'return_count_estimated':1},
                'raw_message_count':1,'chat_pages':[{'has_more':False}],
                'messages':[{'id':'9999999999999999999','time':1700000000000,'role':'User','type':'text',
                    'content':'=1+1\x00\r\n测试😀'+'长'*40000,'card_text':'<卡片>&文字'}]}]}


class ExportTests(unittest.TestCase):
    def test_long_text_ids_money_multiple_goods_and_no_formulas(self):
        data=fixture()
        with tempfile.TemporaryDirectory() as d:
            src=Path(d)/'input.json';target=Path(d)/'result.xlsx'
            src.write_text(json.dumps(data,ensure_ascii=False),encoding='utf-8')
            result=export(src,target)
            self.assertEqual(result['counts']['goods_rows'],2)
            self.assertEqual(result['counts']['chat_rows'],3)
            sheets,_=make_sheets(data)
            self.assertEqual(''.join(r[7] for r in sheets[2]['rows']),data['records'][0]['messages'][0]['content'].replace('\x00','\\u0000'))
            self.assertEqual(sheets[0]['rows'][0][9],123.45)
            self.assertEqual(sheets[1]['rows'][0][8],123.45)
            self.assertEqual(sheets[1]['rows'][0][12],0.5)
            with zipfile.ZipFile(target) as z:
                for n in [1,2,3,4]:
                    root=ET.fromstring(z.read(f'xl/worksheets/sheet{n}.xml'))
                    self.assertFalse(root.findall('.//{'+NS+'}f'))
                    cell=root.find('.//{'+NS+'}c[@r="A6"]')
                    self.assertEqual(cell.get('t'),'inlineStr')
                    self.assertEqual(''.join(cell.itertext()),data['records'][0]['order_id'])
                styles=ET.fromstring(z.read('xl/styles.xml'))
                xfs=styles.find('{'+NS+'}cellXfs')
                self.assertTrue(all(x.get('fillId')=='2' for x in list(xfs)[:5]))

    def test_incomplete_or_out_of_window_input_is_rejected(self):
        for mutate in [lambda d:d['acceptance'].update(complete_for_saved_scope=False),
                       lambda d:d['records'][0]['chat_pages'][0].update(has_more=True),
                       lambda d:d['records'][0]['messages'][0].update(time=1900000000000),
                       lambda d:d['records'][0].update(order_id=1234567890123456789)]:
            d=fixture();mutate(d)
            with self.assertRaises(ValueError):make_sheets(d)

    def test_empty_accepted_scope_and_blank_values(self):
        d=fixture();d['records']=[];d['acceptance'].update(expected=0,complete=0)
        sheets,counts=make_sheets(d)
        self.assertTrue(all(not s['rows'] for s in sheets))
        self.assertEqual(counts['linked_messages'],0)
        d=fixture();d['records'][0]['profile']['store_spend_yuan']=None
        self.assertIsNone(make_sheets(d)[0][1]['rows'][0][8])

if __name__=='__main__':unittest.main()
