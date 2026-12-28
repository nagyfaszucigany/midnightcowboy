import { installWorkspacePackages, runWorkspaceCommandRemote } from './workspaceApi';
import type { WorkspaceFile } from '../types/workspace';

const PYTHON_STDLIB = new Set([
  '__future__',
  '__main__',
  '_abc',
  '_ast',
  '_bisect',
  '_blake2',
  '_codecs',
  '_collections',
  '_collections_abc',
  '_compat_pickle',
  '_compression',
  '_contextvars',
  '_csv',
  '_ctypes',
  '_datetime',
  '_decimal',
  '_elementtree',
  '_functools',
  '_hashlib',
  '_heapq',
  '_imp',
  '_io',
  '_json',
  '_locale',
  '_lsprof',
  '_lzma',
  '_markupbase',
  '_md5',
  '_operator',
  '_osx_support',
  '_pickle',
  '_posixsubprocess',
  '_py_abc',
  '_pydecimal',
  '_pyio',
  '_queue',
  '_random',
  '_sha1',
  '_sha256',
  '_sha3',
  '_sha512',
  '_signal',
  '_sitebuiltins',
  '_socket',
  '_sqlite3',
  '_sre',
  '_ssl',
  '_stat',
  '_statistics',
  '_string',
  '_strptime',
  '_struct',
  '_symtable',
  '_thread',
  '_threading_local',
  '_tkinter',
  '_tracemalloc',
  '_typing',
  '_uuid',
  '_warnings',
  '_weakref',
  '_weakrefset',
  'abc',
  'aifc',
  'argparse',
  'array',
  'ast',
  'asynchat',
  'asyncio',
  'asyncore',
  'atexit',
  'audioop',
  'base64',
  'bdb',
  'binascii',
  'binhex',
  'bisect',
  'builtins',
  'bz2',
  'calendar',
  'cgi',
  'cgitb',
  'chunk',
  'cmath',
  'cmd',
  'code',
  'codecs',
  'codeop',
  'collections',
  'colorsys',
  'compileall',
  'compression',
  'concurrent',
  'configparser',
  'contextlib',
  'contextvars',
  'copy',
  'copyreg',
  'cProfile',
  'crypt',
  'csv',
  'ctypes',
  'curses',
  'dataclasses',
  'datetime',
  'dbm',
  'decimal',
  'difflib',
  'dis',
  'distutils',
  'doctest',
  'email',
  'encodings',
  'ensurepip',
  'enum',
  'errno',
  'faulthandler',
  'fcntl',
  'filecmp',
  'fileinput',
  'fnmatch',
  'fractions',
  'ftplib',
  'functools',
  'gc',
  'genericpath',
  'getopt',
  'getpass',
  'gettext',
  'glob',
  'graphlib',
  'grp',
  'gzip',
  'hashlib',
  'heapq',
  'hmac',
  'html',
  'http',
  'idlelib',
  'imaplib',
  'imghdr',
  'importlib',
  'inspect',
  'io',
  'ipaddress',
  'itertools',
  'json',
  'keyword',
  'lib2to3',
  'linecache',
  'locale',
  'logging',
  'lzma',
  'mailbox',
  'mailcap',
  'marshal',
  'math',
  'mimetypes',
  'mmap',
  'modulefinder',
  'msilib',
  'msvcrt',
  'multiprocessing',
  'netrc',
  'nis',
  'nntplib',
  'ntpath',
  'numbers',
  'opcode',
  'operator',
  'optparse',
  'os',
  'ossaudiodev',
  'pathlib',
  'pdb',
  'pickle',
  'pickletools',
  'pipes',
  'pkgutil',
  'platform',
  'plistlib',
  'poplib',
  'posix',
  'posixpath',
  'pprint',
  'profile',
  'pstats',
  'pty',
  'pwd',
  'py_compile',
  'pyclbr',
  'pydoc',
  'pydoc_data',
  'pyexpat',
  'queue',
  'quopri',
  'random',
  're',
  'readline',
  'reprlib',
  'resource',
  'rlcompleter',
  'runpy',
  'sched',
  'secrets',
  'select',
  'selectors',
  'shelve',
  'shlex',
  'shutil',
  'signal',
  'site',
  'smtpd',
  'smtplib',
  'sndhdr',
  'socket',
  'socketserver',
  'spwd',
  'sqlite3',
  'sre_compile',
  'sre_constants',
  'sre_parse',
  'ssl',
  'stat',
  'statistics',
  'string',
  'stringprep',
  'struct',
  'subprocess',
  'sunau',
  'symtable',
  'sys',
  'sysconfig',
  'syslog',
  'tabnanny',
  'tarfile',
  'telnetlib',
  'tempfile',
  'termios',
  'test',
  'textwrap',
  'threading',
  'time',
  'timeit',
  'tkinter',
  'token',
  'tokenize',
  'tomllib',
  'trace',
  'traceback',
  'tracemalloc',
  'tty',
  'turtle',
  'turtledemo',
  'types',
  'typing',
  'unicodedata',
  'unittest',
  'urllib',
  'uu',
  'uuid',
  'venv',
  'warnings',
  'wave',
  'weakref',
  'webbrowser',
  'winreg',
  'winsound',
  'wsgiref',
  'xdrlib',
  'xml',
  'xmlrpc',
  'zipapp',
  'zipfile',
  'zipimport',
  'zlib',
  'zoneinfo',
]);

const PYTHON_IMPORT_TO_DISTRIBUTION: Record<string, string> = {
  PIL: 'pillow',
  'PIL.Image': 'pillow',
  cv2: 'opencv-python-headless',
  bs4: 'beautifulsoup4',
  yaml: 'pyyaml',
  sklearn: 'scikit-learn',
  skimage: 'scikit-image',
  skopt: 'scikit-optimize',
  Crypto: 'pycryptodome',
  Cryptodome: 'pycryptodomex',
  jwt: 'pyjwt',
  dotenv: 'python-dotenv',
  dateutil: 'python-dateutil',
  magic: 'python-magic',
  OpenSSL: 'pyopenssl',
  serial: 'pyserial',
  usb: 'pyusb',
  gi: 'pygobject',
  wx: 'wxpython',
  flask_restful: 'flask-restful',
  flask_sqlalchemy: 'flask-sqlalchemy',
  flask_cors: 'flask-cors',
  flask_jwt_extended: 'flask-jwt-extended',
  flask_login: 'flask-login',
  flask_migrate: 'flask-migrate',
  flask_socketio: 'flask-socketio',
  flask_wtf: 'flask-wtf',
  flask_bcrypt: 'flask-bcrypt',
  flask_caching: 'flask-caching',
  flask_compress: 'flask-compress',
  flask_mail: 'flask-mail',
  flask_restx: 'flask-restx',
  flask_admin: 'flask-admin',
  flask_session: 'flask-session',
  pydantic_settings: 'pydantic-settings',
  psycopg: 'psycopg',
  psycopg2: 'psycopg2-binary',
  MySQLdb: 'mysqlclient',
  pymysql: 'pymysql',
  aiomysql: 'aiomysql',
  asyncpg: 'asyncpg',
  pymongo: 'pymongo',
  motor: 'motor',
  botocore: 'botocore',
  googleapiclient: 'google-api-python-client',
  google_auth_oauthlib: 'google-auth-oauthlib',
  google: 'google-api-python-client',
  'google.genai': 'google-genai',
  'google.generativeai': 'google-generativeai',
  'google.auth': 'google-auth',
  'google.cloud.storage': 'google-cloud-storage',
  'google.cloud.bigquery': 'google-cloud-bigquery',
  'google.cloud.firestore': 'google-cloud-firestore',
  'google.oauth2': 'google-auth',
  google_genai: 'google-genai',
  genai: 'google-genai',
  websocket: 'websocket-client',
  lxml: 'lxml',
  html5lib: 'html5lib',
  PIL_Image: 'pillow',
  skimage_io: 'scikit-image',
  statsmodels: 'statsmodels',
  torchvision: 'torchvision',
  torchaudio: 'torchaudio',
  keras: 'keras',
  keras_cv: 'keras-cv',
  jax: 'jax',
  flax: 'flax',
  optax: 'optax',
  onnx: 'onnx',
  onnxruntime: 'onnxruntime',
  numba: 'numba',
  dask: 'dask',
  xarray: 'xarray',
  networkx: 'networkx',
  igraph: 'igraph',
  librosa: 'librosa',
  soundfile: 'soundfile',
  pydub: 'pydub',
  moviepy: 'moviepy',
  imageio: 'imageio',
  pyzbar: 'pyzbar',
  qrcode: 'qrcode',
  reportlab: 'reportlab',
  docx: 'python-docx',
  openpyxl: 'openpyxl',
  xlrd: 'xlrd',
  xlsxwriter: 'xlsxwriter',
  pptx: 'python-pptx',
  pdfplumber: 'pdfplumber',
  PyPDF2: 'pypdf2',
  pypdf: 'pypdf',
  fitz: 'pymupdf',
  jinja2: 'jinja2',
  mako: 'mako',
  bleach: 'bleach',
  validators: 'validators',
  typer: 'typer',
  tqdm: 'tqdm',
  colorama: 'colorama',
  tabulate: 'tabulate',
  loguru: 'loguru',
  structlog: 'structlog',
  sentry_sdk: 'sentry-sdk',
  prometheus_client: 'prometheus-client',
  hypothesis: 'hypothesis',
  faker: 'faker',
  factory: 'factory-boy',
  freezegun: 'freezegun',
  responses: 'responses',
  httpretty: 'httpretty',
  coverage: 'coverage',
  firebase_admin: 'firebase-admin',
  supabase: 'supabase',
  twilio: 'twilio',
  stripe: 'stripe',
  slack_sdk: 'slack-sdk',
  discord: 'discord.py',
  telegram: 'python-telegram-bot',
  telebot: 'pytelegrambotapi',
  aiogram: 'aiogram',
  pyrogram: 'pyrogram',
  tweepy: 'tweepy',
  praw: 'praw',
  feedparser: 'feedparser',
  geopy: 'geopy',
  shapely: 'shapely',
  geopandas: 'geopandas',
  folium: 'folium',
  rasterio: 'rasterio',
  pyproj: 'pyproj',
  fiona: 'fiona',
  simplejson: 'simplejson',
  orjson: 'orjson',
  ujson: 'ujson',
  msgpack: 'msgpack',
  toml: 'toml',
  tomlkit: 'tomlkit',
  ruamel: 'ruamel.yaml',
  'ruamel.yaml': 'ruamel.yaml',
  'zope.interface': 'zope.interface',
  pygments: 'pygments',
  markupsafe: 'markupsafe',
  itsdangerous: 'itsdangerous',
  passlib: 'passlib',
  bcrypt: 'bcrypt',
  argon2: 'argon2-cffi',
  nacl: 'pynacl',
  cryptography: 'cryptography',
  paramiko: 'paramiko',
  fabric: 'fabric',
  ansible: 'ansible',
  docker: 'docker',
  kubernetes: 'kubernetes',
  e2b: 'e2b',
  e2b_code_interpreter: 'e2b-code-interpreter',
  deepgram: 'deepgram-sdk',
  elevenlabs: 'elevenlabs',
  replicate: 'replicate',
  huggingface_hub: 'huggingface-hub',
  datasets: 'datasets',
  tokenizers: 'tokenizers',
  sentencepiece: 'sentencepiece',
  safetensors: 'safetensors',
  sklearn_crfsuite: 'sklearn-crfsuite',
  umap: 'umap-learn',
  hdbscan: 'hdbscan',
  imblearn: 'imbalanced-learn',
  lightfm: 'lightfm',
  surprise: 'scikit-surprise',
  lime: 'lime',
  shap: 'shap',
  eli5: 'eli5',
  optuna: 'optuna',
  ray: 'ray',
  mlflow: 'mlflow',
  wandb: 'wandb',
  tensorboard: 'tensorboard',
  gradio: 'gradio',
  streamlit: 'streamlit',
  dash: 'dash',
  panel: 'panel',
  nicegui: 'nicegui',
  reflex: 'reflex',
  textual: 'textual',
  prompt_toolkit: 'prompt-toolkit',
  pyautogui: 'pyautogui',
  pynput: 'pynput',
  psutil: 'psutil',
  gpustat: 'gpustat',
  pynvml: 'pynvml',
  cpuinfo: 'py-cpuinfo',
  distro: 'distro',
  packaging: 'packaging',
  pytz: 'pytz',
  tzlocal: 'tzlocal',
  arrow: 'arrow',
  pendulum: 'pendulum',
  humanize: 'humanize',
  croniter: 'croniter',
  schedule: 'schedule',
  apscheduler: 'apscheduler',
  celery: 'celery',
  rq: 'rq',
  dramatiq: 'dramatiq',
  huey: 'huey',
  kafka: 'kafka-python',
  pika: 'pika',
  kombu: 'kombu',
  nats: 'nats-py',
  zmq: 'pyzmq',
  grpc: 'grpcio',
  graphql: 'graphql-core',
  graphene: 'graphene',
  strawberry: 'strawberry-graphql',
  ariadne: 'ariadne',
  socketio: 'python-socketio',
  engineio: 'python-engineio',
  gevent: 'gevent',
  eventlet: 'eventlet',
  trio: 'trio',
  anyio: 'anyio',
  tornado: 'tornado',
  aiofiles: 'aiofiles',
  aioredis: 'aioredis',
  aiobotocore: 'aiobotocore',
  cloudinary: 'cloudinary',
  minio: 'minio',
  google_cloud_storage: 'google-cloud-storage',
  google_cloud_bigquery: 'google-cloud-bigquery',
  snowflake: 'snowflake-connector-python',
  clickhouse_driver: 'clickhouse-driver',
  influxdb: 'influxdb',
  influxdb_client: 'influxdb-client',
  ldap3: 'ldap3',
  oauthlib: 'oauthlib',
  requests_oauthlib: 'requests-oauthlib',
  authlib: 'authlib',
  django: 'django',
  rest_framework: 'djangorestframework',
  corsheaders: 'django-cors-headers',
  channels: 'channels',
  allauth: 'django-allauth',
  debug_toolbar: 'django-debug-toolbar',
  environ: 'django-environ',
  whitenoise: 'whitenoise',
  gunicorn: 'gunicorn',
  waitress: 'waitress',
  hypercorn: 'hypercorn',
  daphne: 'daphne',
  cbor2: 'cbor2',
  cloudpickle: 'cloudpickle',
  joblib: 'joblib',
  dill: 'dill',
  jsonpickle: 'jsonpickle',
  marshmallow: 'marshmallow',
  cerberus: 'cerberus',
  voluptuous: 'voluptuous',
  cattrs: 'cattrs',
  boltons: 'boltons',
  toolz: 'toolz',
  more_itertools: 'more-itertools',
  sortedcontainers: 'sortedcontainers',
  pyrsistent: 'pyrsistent',
  frozendict: 'frozendict',
  cachetools: 'cachetools',
  diskcache: 'diskcache',
  tenacity: 'tenacity',
  backoff: 'backoff',
  ratelimit: 'ratelimit',
  limits: 'limits',
  slowapi: 'slowapi',
  flask_limiter: 'flask-limiter',
  django_ratelimit: 'django-ratelimit',
  flower: 'flower',
  supervisor: 'supervisor',
  honcho: 'honcho',
  dynaconf: 'dynaconf',
  hydra: 'hydra-core',
  omegaconf: 'omegaconf',
  configargparse: 'configargparse',
  coloredlogs: 'coloredlogs',
  colorlog: 'colorlog',
  termcolor: 'termcolor',
  prettytable: 'prettytable',
  urwid: 'urwid',
  questionary: 'questionary',
  inquirer: 'inquirer',
  pyfiglet: 'pyfiglet',
  emoji: 'emoji',
  babel: 'babel',
  langdetect: 'langdetect',
  langchain: 'langchain',
  langchain_community: 'langchain-community',
  langchain_core: 'langchain-core',
  langgraph: 'langgraph',
  llama_index: 'llama-index',
  chromadb: 'chromadb',
  pinecone: 'pinecone-client',
  weaviate: 'weaviate-client',
  qdrant_client: 'qdrant-client',
  faiss: 'faiss-cpu',
  annoy: 'annoy',
  tiktoken: 'tiktoken',
  sentence_transformers: 'sentence-transformers',
  cohere: 'cohere',
  mistralai: 'mistralai',
  groq: 'groq',
  ollama: 'ollama',
  litellm: 'litellm',
  dspy: 'dspy-ai',
  outlines: 'outlines',
  pyaudio: 'pyaudio',
  sounddevice: 'sounddevice',
  pysrt: 'pysrt',
  srt: 'srt',
  ffmpeg: 'ffmpeg-python',
  av: 'av',
  decord: 'decord',
  pyttsx3: 'pyttsx3',
  gtts: 'gtts',
  speech_recognition: 'speechrecognition',
  webrtcvad: 'webrtcvad',
  vosk: 'vosk',
  whisper: 'openai-whisper',
  faster_whisper: 'faster-whisper',
  PyQt5: 'pyqt5',
  PyQt6: 'pyqt6',
  PySide2: 'pyside2',
  PySide6: 'pyside6',
  kivy: 'kivy',
  flet: 'flet',
  toga: 'toga',
  eel: 'eel',
  webview: 'pywebview',
  pyinstaller: 'pyinstaller',
  cx_Freeze: 'cx-freeze',
  nuitka: 'nuitka',
  cython: 'cython',
  cffi: 'cffi',
  pybind11: 'pybind11',
  twine: 'twine',
  flit: 'flit',
  hatchling: 'hatchling',
  pdm: 'pdm',
  pipenv: 'pipenv',
  pipx: 'pipx',
  nox: 'nox',
  tox: 'tox',
  pre_commit: 'pre-commit',
  black: 'black',
  isort: 'isort',
  flake8: 'flake8',
  pylint: 'pylint',
  mypy: 'mypy',
  pyright: 'pyright',
  ruff: 'ruff',
  bandit: 'bandit',
  safety: 'safety',
  autopep8: 'autopep8',
  yapf: 'yapf',
  pycodestyle: 'pycodestyle',
  pydocstyle: 'pydocstyle',
  pyflakes: 'pyflakes',
  radon: 'radon',
  xenon: 'xenon',
  vulture: 'vulture',
  prospector: 'prospector',
  pyre: 'pyre-check',
  requests_mock: 'requests-mock',
  pytest_asyncio: 'pytest-asyncio',
  pytest_cov: 'pytest-cov',
  pytest_mock: 'pytest-mock',
  pytest_django: 'pytest-django',
  pytest_xdist: 'pytest-xdist',
  pytest_timeout: 'pytest-timeout',
  pytest_html: 'pytest-html',
  pytest_bdd: 'pytest-bdd',
  pytest_benchmark: 'pytest-benchmark',
  vcr: 'vcrpy',
  betamax: 'betamax',
  seleniumbase: 'seleniumbase',
  webdriver_manager: 'webdriver-manager',
  pyppeteer: 'pyppeteer',
  htmlmin: 'htmlmin',
  cssutils: 'cssutils',
  tinycss2: 'tinycss2',
  premailer: 'premailer',
  weasyprint: 'weasyprint',
  pdfkit: 'pdfkit',
  imgkit: 'imgkit',
  camelot: 'camelot-py',
  tabula: 'tabula-py',
  docxtpl: 'docxtpl',
  odf: 'odfpy',
  pyarrow: 'pyarrow',
  fastparquet: 'fastparquet',
  h5py: 'h5py',
  tables: 'tables',
  zarr: 'zarr',
  netCDF4: 'netcdf4',
  obspy: 'obspy',
  astropy: 'astropy',
  skyfield: 'skyfield',
  pint: 'pint',
  uncertainties: 'uncertainties',
  mpmath: 'mpmath',
  gmpy2: 'gmpy2',
  z3: 'z3-solver',
  pysat: 'python-sat',
  cvxpy: 'cvxpy',
  pulp: 'pulp',
  ortools: 'ortools',
  pydot: 'pydot',
  graphviz: 'graphviz',
  plotnine: 'plotnine',
  mplfinance: 'mplfinance',
  wordcloud: 'wordcloud',
  squarify: 'squarify',
  adjustText: 'adjusttext',
  dash_bootstrap_components: 'dash-bootstrap-components',
  streamlit_option_menu: 'streamlit-option-menu',
  streamlit_extras: 'streamlit-extras',
  gradio_client: 'gradio-client',
  chainlit: 'chainlit',
  solara: 'solara',
  taipy: 'taipy',
  shiny: 'shiny',
  fasthtml: 'python-fasthtml',
  flask_assets: 'flask-assets',
  flask_babel: 'flask-babel',
  dash_extensions: 'dash-extensions',
  starlette_exporter: 'starlette-exporter',
  fastapi_pagination: 'fastapi-pagination',
  fastapi_users: 'fastapi-users',
  fastapi_cache: 'fastapi-cache2',
  fastapi_limiter: 'fastapi-limiter',
  fastapi_mail: 'fastapi-mail',
  tortoise: 'tortoise-orm',
  databases: 'databases',
  peewee: 'peewee',
  odmantic: 'odmantic',
  beanie: 'beanie',
  mongoengine: 'mongoengine',
  elasticsearch: 'elasticsearch',
  opensearchpy: 'opensearch-py',
  meilisearch: 'meilisearch',
  algoliasearch: 'algoliasearch',
  typesense: 'typesense',
  cassandra: 'cassandra-driver',
  neo4j: 'neo4j',
  gremlinpython: 'gremlinpython',
  py2neo: 'py2neo',
  couchbase: 'couchbase',
  arango: 'python-arango',
  rethinkdb: 'rethinkdb',
  faust: 'faust-streaming',
  prefect: 'prefect',
  dagster: 'dagster',
  airflow: 'apache-airflow',
  luigi: 'luigi',
  dbt: 'dbt-core',
  great_expectations: 'great-expectations',
  pandera: 'pandera',
  pydantic_extra_types: 'pydantic-extra-types',
  ml_collections: 'ml-collections',
  absl: 'absl-py',
  gin: 'gin-config',
  sacred: 'sacred',
  hyperopt: 'hyperopt',
  vllm: 'vllm',
  timm: 'timm',
  ultralytics: 'ultralytics',
  albumentations: 'albumentations',
  kornia: 'kornia',
  torchmetrics: 'torchmetrics',
  pytorch_lightning: 'pytorch-lightning',
  lightning: 'lightning',
  fastai: 'fastai',
  catalyst: 'catalyst',
  ignite: 'pytorch-ignite',
  deepspeed: 'deepspeed',
  peft: 'peft',
  accelerate: 'accelerate',
  bitsandbytes: 'bitsandbytes',
  trl: 'trl',
  diffusers: 'diffusers',
  controlnet_aux: 'controlnet-aux',
  open_clip: 'open-clip-torch',
  facenet_pytorch: 'facenet-pytorch',
  insightface: 'insightface',
  deepface: 'deepface',
  face_recognition: 'face-recognition',
  dlib: 'dlib',
  pytesseract: 'pytesseract',
  easyocr: 'easyocr',
  paddleocr: 'paddleocr',
  doctr: 'python-doctr',
  keras_ocr: 'keras-ocr',
  layoutparser: 'layoutparser',
  pdf2image: 'pdf2image',
  pikepdf: 'pikepdf',
  fpdf: 'fpdf2',
  fpdf2: 'fpdf2',
  svglib: 'svglib',
  cairosvg: 'cairosvg',
  wand: 'wand',
  imagehash: 'imagehash',
  mahotas: 'mahotas',
  SimpleITK: 'simpleitk',
  nibabel: 'nibabel',
  pydicom: 'pydicom',
  openslide: 'openslide-python',
  tifffile: 'tifffile',
  Bio: 'biopython',
  rdkit: 'rdkit',
  ase: 'ase',
  pymatgen: 'pymatgen',
  MDAnalysis: 'mdanalysis',
  mdtraj: 'mdtraj',
  nilearn: 'nilearn',
  mne: 'mne',
  neurokit2: 'neurokit2',
  heartpy: 'heartpy',
  wfdb: 'wfdb',
  pyedflib: 'pyedflib',
  geojson: 'geojson',
  cartopy: 'cartopy',
  contextily: 'contextily',
  osmnx: 'osmnx',
  reverse_geocoder: 'reverse-geocoder',
  timezonefinder: 'timezonefinder',
  pytrends: 'pytrends',
  yfinance: 'yfinance',
  fredapi: 'fredapi',
  quandl: 'quandl',
  ccxt: 'ccxt',
  web3: 'web3',
  eth_account: 'eth-account',
  solana: 'solana',
  bitcoinlib: 'bitcoinlib',
  binance: 'python-binance',
  ib_insync: 'ib-insync',
  backtrader: 'backtrader',
  quantstats: 'quantstats',
  finta: 'finta',
  ta: 'ta',
  arch: 'arch',
  pymc: 'pymc',
  emcee: 'emcee',
  pingouin: 'pingouin',
  lifelines: 'lifelines',
  prophet: 'prophet',
  pmdarima: 'pmdarima',
  neuralprophet: 'neuralprophet',
  statsforecast: 'statsforecast',
  sktime: 'sktime',
  tsfresh: 'tsfresh',
  tslearn: 'tslearn',
  ruptures: 'ruptures',
  pywt: 'pywavelets',
  essentia: 'essentia',
  madmom: 'madmom',
  aubio: 'aubio',
  rtmidi: 'python-rtmidi',
  mido: 'mido',
  pretty_midi: 'pretty-midi',
  music21: 'music21',
  mingus: 'mingus',
  abjad: 'abjad',
  pyfluidsynth: 'pyfluidsynth',
  pyo: 'pyo',
  supriya: 'supriya',
  pytube: 'pytube',
  yt_dlp: 'yt-dlp',
  scikit_video: 'scikit-video',
  pims: 'pims',
  ffmpy: 'ffmpy',
  streamlink: 'streamlink',
  vidgear: 'vidgear',
  roboflow: 'roboflow',
  kaggle: 'kaggle',
  opendatasets: 'opendatasets',
  ucimlrepo: 'ucimlrepo',
  mlxtend: 'mlxtend',
  category_encoders: 'category-encoders',
  feature_engine: 'feature-engine',
  featuretools: 'featuretools',
  sweetviz: 'sweetviz',
  ydata_profiling: 'ydata-profiling',
  dtale: 'dtale',
  great_tables: 'great-tables',
  pygwalker: 'pygwalker',
  holoviews: 'holoviews',
  hvplot: 'hvplot',
  datashader: 'datashader',
  geoviews: 'geoviews',
  pydeck: 'pydeck',
  keplergl: 'keplergl',
  pyecharts: 'pyecharts',
  kaleido: 'kaleido',
  bqplot: 'bqplot',
  ipyleaflet: 'ipyleaflet',
  ipywidgets: 'ipywidgets',
  ipython: 'ipython',
  IPython: 'ipython',
  jupyter: 'jupyter',
  notebook: 'notebook',
  nbformat: 'nbformat',
  nbconvert: 'nbconvert',
  papermill: 'papermill',
  nbclient: 'nbclient',
  jupytext: 'jupytext',
  voila: 'voila',
  pyvirtualdisplay: 'pyvirtualdisplay',
  xvfbwrapper: 'xvfbwrapper',
  vtk: 'vtk',
  pyvista: 'pyvista',
  open3d: 'open3d',
  trimesh: 'trimesh',
  meshio: 'meshio',
  pyrender: 'pyrender',
  moderngl: 'moderngl',
  glfw: 'glfw',
  pyglet: 'pyglet',
  arcade: 'arcade',
  pymunk: 'pymunk',
  box2d: 'box2d-py',
  ursina: 'ursina',
  panda3d: 'panda3d',
  vispy: 'vispy',
  pyqtgraph: 'pyqtgraph',
  superqt: 'superqt',
  qdarkstyle: 'qdarkstyle',
  qtpy: 'qtpy',
  magicgui: 'magicgui',
  napari: 'napari',
  skan: 'skan',
  cellpose: 'cellpose',
  stardist: 'stardist',
  deepcell: 'deepcell',
  monai: 'monai',
  itk: 'itk',
  mpi4py: 'mpi4py',
  petsc4py: 'petsc4py',
  slepc4py: 'slepc4py',
  fipy: 'fipy',
  cantera: 'cantera',
  CoolProp: 'coolprop',
  thermo: 'thermo',
  chemicals: 'chemicals',
  periodictable: 'periodictable',
  mendeleev: 'mendeleev',
  pubchempy: 'pubchempy',
  pybel: 'pybel',
  openmm: 'openmm',
  pyscf: 'pyscf',
  psi4: 'psi4',
  qiskit: 'qiskit',
  cirq: 'cirq',
  pennylane: 'pennylane',
  qutip: 'qutip',
  braket: 'amazon-braket-sdk',
  dimod: 'dimod',
  neal: 'dwave-neal',
  pysmt: 'pysmt',
  antlr4: 'antlr4-python3-runtime',
  lark: 'lark',
  ply: 'ply',
  parsimonious: 'parsimonious',
  tatsu: 'tatsu',
  textx: 'textx',
  astroid: 'astroid',
  tree_sitter: 'tree-sitter',
  libcst: 'libcst',
  parso: 'parso',
  jedi: 'jedi',
  rope: 'rope',
  bowler: 'bowler',
  fissix: 'fissix',
  uncompyle6: 'uncompyle6',
  xdis: 'xdis',
  bytecode: 'bytecode',
  pyro: 'pyro-ppl',
  numpyro: 'numpyro',
  blackjax: 'blackjax',
  pystan: 'pystan',
  cmdstanpy: 'cmdstanpy',
  arviz: 'arviz',
  bambi: 'bambi',
  causalimpact: 'causalimpact',
  dowhy: 'dowhy',
  econml: 'econml',
  causalinference: 'causalinference',
  linearmodels: 'linearmodels',
  imgaug: 'imgaug',
  nlpaug: 'nlpaug',
  googletrans: 'googletrans',
  translators: 'translators',
  deep_translator: 'deep-translator',
  stanza: 'stanza',
  flair: 'flair',
  allennlp: 'allennlp',
  fasttext: 'fasttext',
  bertopic: 'bertopic',
  top2vec: 'top2vec',
  sacremoses: 'sacremoses',
  pycld2: 'pycld2',
  pycld3: 'pycld3',
  textstat: 'textstat',
  sumy: 'sumy',
  newspaper: 'newspaper3k',
  goose3: 'goose3',
  trafilatura: 'trafilatura',
  justext: 'justext',
  boilerpy3: 'boilerpy3',
  html2text: 'html2text',
  mistune: 'mistune',
  markdown2: 'markdown2',
  markdown_it: 'markdown-it-py',
  mdit_py_plugins: 'mdit-py-plugins',
};

const MODULE_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DOTTED_MODULE_REGEX = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;

export interface PythonImportScanResult {
  modules: string[];
  packages: string[];
  directories: string[];
}

export interface WorkspaceDependencyScanResult {
  pythonPackages: string[];
  nodePackages: string[];
  packages: string[];
  directories: string[];
}

const SAFE_INSTALL_PACKAGE_REGEX = /^[a-zA-Z0-9._/@>=<~^!:\[\],+-]{1,160}$/;

const NODE_BUILTINS = new Set([
  'assert',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'constants',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'domain',
  'events',
  'fs',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'repl',
  'sqlite',
  'stream',
  'string_decoder',
  'sys',
  'test',
  'timers',
  'tls',
  'trace_events',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'wasi',
  'worker_threads',
  'zlib',
]);

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function normalizePythonModuleName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const root = trimmed.split('.')[0] ?? '';
  if (!MODULE_NAME_REGEX.test(root)) return '';
  return root;
}

function getDottedPrefixMatches(dotted: string): string[] {
  const parts = dotted.split('.');
  const candidates: string[] = [];
  for (let i = parts.length; i >= 1; i -= 1) {
    candidates.push(parts.slice(0, i).join('.'));
  }
  return candidates;
}

export function mapPythonModuleToPackage(moduleName: string): string {
  const trimmed = moduleName.trim();
  if (!trimmed) return '';
  if (!DOTTED_MODULE_REGEX.test(trimmed)) return '';
  const root = trimmed.split('.')[0] ?? '';
  if (!MODULE_NAME_REGEX.test(root) || PYTHON_STDLIB.has(root)) return '';
  for (const candidate of getDottedPrefixMatches(trimmed)) {
    if (Object.prototype.hasOwnProperty.call(PYTHON_IMPORT_TO_DISTRIBUTION, candidate)) {
      return PYTHON_IMPORT_TO_DISTRIBUTION[candidate]!;
    }
  }
  return root.toLowerCase().replace(/_/g, '-');
}

interface PythonToken {
  kind: 'ident' | 'string' | 'punct' | 'stmtEnd';
  value: string;
}

function tokenizePythonSource(source: string): PythonToken[] {
  const tokens: PythonToken[] = [];
  let i = 0;
  let parenDepth = 0;
  const len = source.length;

  const isIdentStart = (ch: string) => /[A-Za-z_]/.test(ch);
  const isIdentPart = (ch: string) => /[A-Za-z0-9_]/.test(ch);

  const readString = (quote: string, triple: boolean, isRaw: boolean): string => {
    let out = '';
    while (i < len) {
      if (triple) {
        if (source.slice(i, i + 3) === quote.repeat(3)) {
          i += 3;
          return out;
        }
        if (source[i] === '\\' && !isRaw && i + 1 < len) {
          out += source[i]! + source[i + 1]!;
          i += 2;
          continue;
        }
        if (source[i] === '\\' && isRaw && i + 1 < len) {
          out += source[i]! + source[i + 1]!;
          i += 2;
          continue;
        }
        out += source[i]!;
        i += 1;
      } else {
        const ch = source[i]!;
        if (ch === '\n' || ch === '\r') {
          return out;
        }
        if (ch === quote) {
          i += 1;
          return out;
        }
        if (ch === '\\' && i + 1 < len) {
          if (source[i + 1] === '\n') {
            i += 2;
            continue;
          }
          if (source[i + 1] === '\r' && source[i + 2] === '\n') {
            i += 3;
            continue;
          }
          if (isRaw) {
            out += '\\' + source[i + 1]!;
          } else {
            const esc = source[i + 1]!;
            out += esc === 'n' ? '\n' : esc === 't' ? '\t' : esc;
          }
          i += 2;
          continue;
        }
        out += ch;
        i += 1;
      }
    }
    return out;
  };

  while (i < len) {
    const ch = source[i]!;

    if (ch === ' ' || ch === '\t' || ch === '\f') {
      i += 1;
      continue;
    }

    if (ch === '\\') {
      if (source[i + 1] === '\r' && source[i + 2] === '\n') {
        i += 3;
        continue;
      }
      if (source[i + 1] === '\n' || source[i + 1] === '\r') {
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === '#') {
      while (i < len && source[i] !== '\n' && source[i] !== '\r') {
        i += 1;
      }
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && source[i + 1] === '\n') {
        i += 2;
      } else {
        i += 1;
      }
      if (parenDepth === 0) {
        tokens.push({ kind: 'stmtEnd', value: '\n' });
      }
      continue;
    }

    if (ch === ';') {
      i += 1;
      if (parenDepth === 0) {
        tokens.push({ kind: 'stmtEnd', value: ';' });
      }
      continue;
    }

    const prefixMatch = source.slice(i).match(/^([rRuUbBfF]{1,2})("""|'''|"|')/);
    if (prefixMatch) {
      const prefix = prefixMatch[1]!.toLowerCase();
      const delim = prefixMatch[2]!;
      const triple = delim.length === 3;
      i += prefixMatch[0].length;
      const val = readString(delim[0]!, triple, prefix.includes('r'));
      tokens.push({ kind: 'string', value: val });
      continue;
    }

    if (ch === '"' || ch === "'") {
      const triple = source.slice(i, i + 3) === ch.repeat(3);
      i += triple ? 3 : 1;
      const val = readString(ch, triple, false);
      tokens.push({ kind: 'string', value: val });
      continue;
    }

    if (ch === '(' || ch === '[' || ch === '{') {
      parenDepth += 1;
      tokens.push({ kind: 'punct', value: ch });
      i += 1;
      continue;
    }

    if (ch === ')' || ch === ']' || ch === '}') {
      parenDepth = Math.max(0, parenDepth - 1);
      tokens.push({ kind: 'punct', value: ch });
      i += 1;
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(source[i]!)) {
        i += 1;
      }
      tokens.push({ kind: 'ident', value: source.slice(start, i) });
      continue;
    }

    if (ch === ':' && parenDepth === 0) {
      tokens.push({ kind: 'punct', value: ':' });
      i += 1;
      continue;
    }

    tokens.push({ kind: 'punct', value: ch });
    i += 1;
  }

  return tokens;
}

function splitTopLevelStatements(tokens: PythonToken[]): PythonToken[][] {
  const statements: PythonToken[][] = [];
  let current: PythonToken[] = [];

  for (const tok of tokens) {
    if (tok.kind === 'stmtEnd') {
      if (current.length > 0) {
        statements.push(current);
        current = [];
      }
      continue;
    }
    current.push(tok);
  }
  if (current.length > 0) {
    statements.push(current);
  }

  const expanded: PythonToken[][] = [];
  for (const stmt of statements) {
    let start = 0;
    let depth = 0;
    for (let idx = 0; idx < stmt.length; idx += 1) {
      const val = stmt[idx]!.value;
      if (val === '(' || val === '[' || val === '{') depth += 1;
      else if (val === ')' || val === ']' || val === '}') depth = Math.max(0, depth - 1);
      else if (
        depth === 0 &&
        stmt[idx]!.kind === 'punct' &&
        val === ':' &&
        idx + 1 < stmt.length &&
        stmt[idx + 1]!.kind === 'ident' &&
        (stmt[idx + 1]!.value === 'import' || stmt[idx + 1]!.value === 'from')
      ) {
        if (idx > start) {
          expanded.push(stmt.slice(start, idx));
        }
        start = idx + 1;
      }
    }
    if (start < stmt.length) {
      expanded.push(stmt.slice(start));
    }
  }

  return expanded;
}

function collectPythonImportTargets(source: string): { roots: string[]; fullSpecifiers: string[] } {
  const tokens = tokenizePythonSource(source);
  const statements = splitTopLevelStatements(tokens);
  const roots = new Set<string>();
  const fullSpecifiers = new Set<string>();

  const readDotted = (stmt: PythonToken[], startIdx: number): { name: string; nextIdx: number } => {
    const parts: string[] = [];
    let idx = startIdx;
    while (idx < stmt.length && stmt[idx]!.kind === 'ident') {
      parts.push(stmt[idx]!.value);
      idx += 1;
      if (idx < stmt.length && stmt[idx]!.kind === 'punct' && stmt[idx]!.value === '.') {
        idx += 1;
      } else {
        break;
      }
    }
    return { name: parts.join('.'), nextIdx: idx };
  };

  for (const stmt of statements) {
    const first = stmt[0];
    if (!first || first.kind !== 'ident') continue;

    if (first.value === 'import') {
      let idx = 1;
      while (idx < stmt.length) {
        if (stmt[idx]!.kind === 'punct' && stmt[idx]!.value === '.') {
          break;
        }
        const { name, nextIdx } = readDotted(stmt, idx);
        if (name) {
          const root = normalizePythonModuleName(name);
          if (root) roots.add(root);
          fullSpecifiers.add(name);
        }
        idx = nextIdx;
        if (idx < stmt.length && stmt[idx]!.kind === 'ident' && stmt[idx]!.value === 'as') {
          idx += 2;
        }
        while (idx < stmt.length && !(stmt[idx]!.kind === 'punct' && stmt[idx]!.value === ',')) {
          idx += 1;
        }
        if (idx < stmt.length && stmt[idx]!.value === ',') {
          idx += 1;
        }
      }
      continue;
    }

    if (first.value === 'from') {
      const second = stmt[1];
      if (!second || (second.kind === 'punct' && second.value === '.')) {
        continue;
      }
      const { name: baseName, nextIdx } = readDotted(stmt, 1);
      if (!baseName) continue;
      if (nextIdx >= stmt.length || stmt[nextIdx]!.kind !== 'ident' || stmt[nextIdx]!.value !== 'import') {
        continue;
      }
      const root = normalizePythonModuleName(baseName);
      if (root) roots.add(root);

      const matchedChildren: string[] = [];
      let hasUnmappedChild = false;
      let cursor = nextIdx + 1;
      if (cursor < stmt.length && stmt[cursor]!.kind === 'punct' && stmt[cursor]!.value === '(') {
        cursor += 1;
      }
      while (cursor < stmt.length) {
        const tok = stmt[cursor]!;
        if (tok.kind === 'punct' && tok.value === ')') break;
        if (tok.kind === 'punct' && tok.value === '*') {
          hasUnmappedChild = true;
          cursor += 1;
          continue;
        }
        if (tok.kind === 'ident') {
          const candidate = `${baseName}.${tok.value}`;
          if (Object.prototype.hasOwnProperty.call(PYTHON_IMPORT_TO_DISTRIBUTION, candidate)) {
            matchedChildren.push(candidate);
          } else {
            hasUnmappedChild = true;
          }
          cursor += 1;
          if (cursor < stmt.length && stmt[cursor]!.kind === 'ident' && stmt[cursor]!.value === 'as') {
            cursor += 2;
          }
          continue;
        }
        cursor += 1;
      }
      for (const child of matchedChildren) {
        fullSpecifiers.add(child);
      }
      if (matchedChildren.length === 0 || hasUnmappedChild) {
        fullSpecifiers.add(baseName);
      }
    }
  }

  for (let i = 0; i + 2 < tokens.length; i += 1) {
    const t0 = tokens[i]!;
    if (
      t0.kind === 'ident' &&
      (t0.value === '__import__' || t0.value === 'import_module') &&
      tokens[i + 1]!.kind === 'punct' &&
      tokens[i + 1]!.value === '(' &&
      tokens[i + 2]!.kind === 'string'
    ) {
      const arg = tokens[i + 2]!.value.trim();
      if (DOTTED_MODULE_REGEX.test(arg)) {
        const root = normalizePythonModuleName(arg);
        if (root) roots.add(root);
        fullSpecifiers.add(arg);
      }
    }
  }

  return {
    roots: Array.from(roots),
    fullSpecifiers: Array.from(fullSpecifiers),
  };
}

function normalizePythonReqLine(rawLine: string): string {
  const withoutComment = rawLine.replace(/\s+#.*$/, '').trim();
  if (!withoutComment || withoutComment.startsWith('#') || withoutComment.startsWith('-')) {
    return '';
  }
  if (/^(git\+|https?:\/\/|file:|\.)/i.test(withoutComment)) {
    return '';
  }
  const beforeMarker = withoutComment.split(';')[0]?.replace(/\s+/g, '') ?? '';
  if (!beforeMarker || beforeMarker.startsWith('-') || !SAFE_INSTALL_PACKAGE_REGEX.test(beforeMarker)) {
    return '';
  }
  return beforeMarker;
}

function parseRequirementsTxt(content: string): string[] {
  const specs = new Set<string>();
  const joined = content.replace(/\\\r?\n/g, ' ');
  for (const line of joined.split(/\r?\n/)) {
    const cleaned = normalizePythonReqLine(line);
    if (cleaned) specs.add(cleaned);
  }
  return Array.from(specs);
}

function parsePyprojectDependencies(content: string): string[] {
  const specs = new Set<string>();
  const arrayMatch = content.match(/\bdependencies\s*=\s*\[([\s\S]*?)\]/gi);
  if (arrayMatch) {
    for (const block of arrayMatch) {
      const strRe = /["']([^"']+)["']/g;
      let m: RegExpExecArray | null;
      while ((m = strRe.exec(block)) !== null) {
        const cleaned = normalizePythonReqLine(m[1] ?? '');
        if (cleaned) specs.add(cleaned);
      }
    }
  }
  const poetrySection = content.match(/\[tool\.poetry\.dependencies\]([\s\S]*?)(?=\n\[|$)/i);
  if (poetrySection && poetrySection[1]) {
    for (const rawLine of poetrySection[1].split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      if (key.toLowerCase() === 'python') continue;
      if (!key.startsWith('-') && SAFE_INSTALL_PACKAGE_REGEX.test(key)) {
        specs.add(key);
      }
    }
  }
  return Array.from(specs);
}

function normalizeNodePackageSpecifier(rawSpecifier: string): string {
  const spec = rawSpecifier.trim();
  if (
    !spec ||
    spec.startsWith('.') ||
    spec.startsWith('/') ||
    spec.startsWith('#') ||
    spec.startsWith('@/') ||
    spec.startsWith('~/') ||
    /^(node|bun|http|https|data|file|virtual|npm|jsr):/i.test(spec)
  ) {
    return '';
  }
  let pkgName = '';
  if (spec.startsWith('@')) {
    const parts = spec.split('/');
    if (parts.length < 2 || !parts[0] || !parts[1]) return '';
    pkgName = `${parts[0]}/${parts[1]}`;
  } else {
    pkgName = spec.split('/')[0] ?? '';
  }
  if (!pkgName || NODE_BUILTINS.has(pkgName)) return '';
  if (pkgName.startsWith('-') || !SAFE_INSTALL_PACKAGE_REGEX.test(pkgName)) return '';
  return pkgName;
}

function stripJsCommentsPreserveStrings(source: string): string {
  let out = '';
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const c = source[i]!;
        out += c;
        if (c === '\\' && i + 1 < len) {
          out += source[i + 1]!;
          i += 2;
          continue;
        }
        if (c === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < len && !(source[i] === '*' && source[i + 1] === '/')) {
        i += 1;
      }
      i += 2;
      out += ' ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function extractNodeImportsFromSource(source: string): string[] {
  const cleaned = stripJsCommentsPreserveStrings(source);
  const found = new Set<string>();
  const patterns = [
    /(?:^|[\s;{}()])import\s+(?:[\s\S]*?\s+from\s+)?(['"])([^'"\n]+)\1/g,
    /(?:^|[\s;{}()])export\s+[\s\S]*?\s+from\s+(['"])([^'"\n]+)\1/g,
    /\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,
    /\brequire\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(cleaned)) !== null) {
      const normalized = normalizeNodePackageSpecifier(m[2] ?? '');
      if (normalized) found.add(normalized);
    }
  }
  return Array.from(found).sort();
}

function parsePackageJsonDeps(content: string): { declared: string[]; specs: string[] } {
  try {
    const parsed = JSON.parse(content) as {
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
    };
    const specs: string[] = [];
    const declared: string[] = [];
    const seen = new Set<string>();
    const addSection = (section?: Record<string, unknown>) => {
      if (!section || typeof section !== 'object') return;
      for (const [name, rawVer] of Object.entries(section)) {
        const cleanName = name.trim();
        if (!cleanName || cleanName.startsWith('-') || !SAFE_INSTALL_PACKAGE_REGEX.test(cleanName)) {
          continue;
        }
        if (seen.has(cleanName)) continue;
        seen.add(cleanName);
        declared.push(cleanName);
        const ver = typeof rawVer === 'string' ? rawVer.trim().replace(/\s+/g, '') : '';
        if (
          ver &&
          !/^(file:|workspace:|link:|git:|http|https)/i.test(ver) &&
          SAFE_INSTALL_PACKAGE_REGEX.test(`${cleanName}@${ver}`)
        ) {
          specs.push(`${cleanName}@${ver}`);
        } else {
          specs.push(cleanName);
        }
      }
    };
    addSection(parsed.dependencies);
    addSection(parsed.devDependencies);
    return { declared, specs };
  } catch {
    return { declared: [], specs: [] };
  }
}

function extractNodePackageBaseName(spec: string): string {
  const trimmed = spec.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('@')) {
    const atIdx = trimmed.indexOf('@', 1);
    return atIdx > 0 ? trimmed.slice(0, atIdx) : trimmed;
  }
  const atIdx = trimmed.indexOf('@');
  return atIdx > 0 ? trimmed.slice(0, atIdx) : trimmed;
}

function extractPythonPackageBaseName(spec: string): string {
  const m = spec.trim().match(/^([A-Za-z0-9._-]+)/);
  return m?.[1] ? m[1] : spec.trim();
}

export function extractPythonImportsFromSource(source: string): string[] {
  return collectPythonImportTargets(source).roots;
}

export function scanWorkspacePythonImports(
  files: Record<string, WorkspaceFile>,
): PythonImportScanResult {
  const modules = new Set<string>();
  const directories = new Set<string>();
  const localModuleNames = new Set<string>();
  const pythonPackageDirs = new Set<string>();
  let hasPythonProjectFiles = false;

  for (const fileName of Object.keys(files)) {
    const normalizedPath = fileName.replace(/\\/g, '/').replace(/^\/+/, '');
    const segments = normalizedPath.split('/').filter(Boolean);
    const lastSeg = (segments[segments.length - 1] ?? '').toLowerCase();
    const isPy = lastSeg.endsWith('.py');
    if (isPy || lastSeg === 'requirements.txt' || lastSeg === 'pyproject.toml') {
      hasPythonProjectFiles = true;
    }
    if (segments.length > 1) {
      directories.add(segments.slice(0, -1).join('/'));
      if (isPy) {
        for (let i = 0; i < segments.length - 1; i += 1) {
          const seg = segments[i];
          if (seg) pythonPackageDirs.add(seg);
        }
      }
    }
    const base = segments[segments.length - 1] ?? '';
    if (isPy) {
      localModuleNames.add(base.slice(0, -3));
    }
  }

  for (const dirName of pythonPackageDirs) {
    localModuleNames.add(dirName);
  }

  const packages = new Set<string>();

  for (const file of Object.values(files)) {
    const fileName = file.name.replace(/\\/g, '/');
    const lowerName = fileName.toLowerCase();
    if (lowerName === 'requirements.txt' || lowerName.endsWith('/requirements.txt')) {
      for (const spec of parseRequirementsTxt(file.content)) {
        packages.add(spec);
      }
      continue;
    }
    if (lowerName === 'pyproject.toml' || lowerName.endsWith('/pyproject.toml')) {
      for (const spec of parsePyprojectDependencies(file.content)) {
        packages.add(spec);
      }
      continue;
    }
    if (!lowerName.endsWith('.py')) continue;
    const extracted = collectPythonImportTargets(file.content);
    for (const moduleName of extracted.roots) {
      if (localModuleNames.has(moduleName)) continue;
      if (PYTHON_STDLIB.has(moduleName)) continue;
      modules.add(moduleName);
    }
    for (const spec of extracted.fullSpecifiers) {
      const root = normalizePythonModuleName(spec);
      if (!root || localModuleNames.has(root) || PYTHON_STDLIB.has(root)) continue;
      const pkg = mapPythonModuleToPackage(spec);
      if (pkg) packages.add(pkg);
    }
  }

  if (hasPythonProjectFiles) {
    packages.add('python-dotenv');
  }

  return {
    modules: Array.from(modules).sort(),
    packages: Array.from(packages).sort(),
    directories: Array.from(directories).sort(),
  };
}

export function scanWorkspaceDependencies(
  files: Record<string, WorkspaceFile>,
): WorkspaceDependencyScanResult {
  const pyScan = scanWorkspacePythonImports(files);
  const nodeSpecs = new Map<string, string>();
  const directories = new Set<string>(pyScan.directories);
  let hasPackageJson = false;
  let hasNodeRuntimeCode = false;

  const pkgJsonFile = files['package.json'];
  if (pkgJsonFile) {
    hasPackageJson = true;
    const { declared, specs } = parsePackageJsonDeps(pkgJsonFile.content);
    for (let i = 0; i < declared.length; i += 1) {
      const name = declared[i]!;
      const spec = specs[i] ?? name;
      nodeSpecs.set(name, spec);
    }
  }

  for (const file of Object.values(files)) {
    const normalizedPath = file.name.replace(/\\/g, '/').replace(/^\/+/, '');
    const lower = normalizedPath.toLowerCase();
    const isJsTs =
      lower.endsWith('.js') ||
      lower.endsWith('.mjs') ||
      lower.endsWith('.cjs') ||
      lower.endsWith('.ts') ||
      lower.endsWith('.tsx') ||
      lower.endsWith('.jsx');
    if (!isJsTs) continue;
    const segments = normalizedPath.split('/').filter(Boolean);
    if (segments.length > 1) {
      directories.add(segments.slice(0, -1).join('/'));
    }
    if (
      lower.endsWith('.ts') ||
      lower.endsWith('.tsx') ||
      lower.endsWith('.mjs') ||
      lower.endsWith('.cjs') ||
      /\bprocess\.env\b|\brequire\s*\(|\bmodule\.exports\b/.test(file.content)
    ) {
      hasNodeRuntimeCode = true;
    }
    const imports = extractNodeImportsFromSource(file.content);
    if (imports.length > 0) {
      hasNodeRuntimeCode = true;
      for (const pkg of imports) {
        if (!nodeSpecs.has(pkg)) {
          nodeSpecs.set(pkg, pkg);
        }
      }
    }
  }

  if ((hasPackageJson || hasNodeRuntimeCode) && !nodeSpecs.has('dotenv')) {
    nodeSpecs.set('dotenv', 'dotenv');
  }

  const nodePackages = Array.from(nodeSpecs.values()).sort();
  return {
    pythonPackages: pyScan.packages,
    nodePackages,
    packages: [...pyScan.packages, ...nodePackages],
    directories: Array.from(directories).sort(),
  };
}

export function chunkPackageList(packages: string[], chunkSize = 20): string[][] {
  const safeSize = Number.isFinite(chunkSize) && chunkSize >= 1 ? Math.floor(chunkSize) : 1;
  const chunks: string[][] = [];
  for (let i = 0; i < packages.length; i += safeSize) {
    chunks.push(packages.slice(i, i + safeSize));
  }
  return chunks;
}

export interface AutoInstallResult {
  installedPackages: string[];
  skippedPackages: string[];
  outputs: string[];
  failedPackages: string[];
  directories: string[];
}

const WORKSPACE_ROOT_PATH = '/home/user/workspace';
const PACKAGE_MARKER_FILE = '/home/user/workspace/.workspace-installed-packages';

export async function ensureWorkspaceDirectories(
  workspaceId: string,
  directories: string[],
): Promise<string[]> {
  const uniqueTargets: string[] = [];
  const seen = new Set<string>();
  for (const dir of directories) {
    const cleaned = dir.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
    if (!cleaned) continue;
    const segments = cleaned.split('/').filter(Boolean);
    if (segments.length === 0 || segments.some((seg) => seg === '.' || seg === '..' || seg.includes('\0'))) {
      continue;
    }
    const target = `${WORKSPACE_ROOT_PATH}/${segments.join('/')}`;
    if (!seen.has(target)) {
      seen.add(target);
      uniqueTargets.push(target);
    }
  }

  if (uniqueTargets.length === 0) return [];

  const created: string[] = [];
  const batches = chunkPackageList(uniqueTargets, 40);
  for (const batch of batches) {
    const quoted = batch.map((target) => shellQuote(target)).join(' ');
    const res = await runWorkspaceCommandRemote(
      workspaceId,
      `mkdir -p -- ${quoted}`,
    ).catch(() => null);
    if (res && res.exit_code === 0) {
      created.push(...batch);
    }
  }
  return created;
}

function normalizeDistName(name: string): string {
  return name.trim().toLowerCase().replace(/[-_.]+/g, '-');
}

export async function autoInstallWorkspaceImports(
  workspaceId: string,
  files: Record<string, WorkspaceFile>,
): Promise<AutoInstallResult> {
  const scan = scanWorkspaceDependencies(files);
  const result: AutoInstallResult = {
    installedPackages: [],
    skippedPackages: [],
    outputs: [],
    failedPackages: [],
    directories: [],
  };

  result.directories = await ensureWorkspaceDirectories(workspaceId, scan.directories);
  await runWorkspaceCommandRemote(
    workspaceId,
    `mkdir -p -- ${shellQuote(WORKSPACE_ROOT_PATH)}`,
  ).catch(() => undefined);

  if (scan.pythonPackages.length === 0 && scan.nodePackages.length === 0) {
    return result;
  }

  const ignoreCmd = [
    `cd ${shellQuote(WORKSPACE_ROOT_PATH)}`,
    'touch .gitignore',
    '(grep -qxF ".workspace-installed-packages" .gitignore || printf "\\n.workspace-installed-packages\\n" >> .gitignore)',
  ].join(' && ');
  await runWorkspaceCommandRemote(workspaceId, ignoreCmd).catch(() => undefined);

  const inspectCmd = [
    'python3 -c "import importlib.metadata as m, re, sys; print(\'PYVER:\' + str(sys.version_info[0]) + \'.\' + str(sys.version_info[1])); [print(\'DIST:\' + re.sub(r\'[-_.]+\', \'-\', d.metadata[\'Name\']).lower()) for d in m.distributions() if d.metadata.get(\'Name\')]" 2>/dev/null || true',
    `node -e "const fs=require('fs'),p=require('path'),nm='/home/user/workspace/node_modules';if(fs.existsSync(nm)){for(const e of fs.readdirSync(nm)){if(e.startsWith('@')){try{for(const s of fs.readdirSync(p.join(nm,e)))console.log('NPKG:'+e+'/'+s)}catch{}}else if(!e.startsWith('.'))console.log('NPKG:'+e)}}" 2>/dev/null || true`,
    `cat ${shellQuote(PACKAGE_MARKER_FILE)} 2>/dev/null || true`,
  ].join('; ');

  const probe = await runWorkspaceCommandRemote(workspaceId, inspectCmd).catch(() => ({
    stdout: '',
    stderr: '',
    exit_code: 1,
  }));

  let pyVer = 'unknown';
  const liveInstalledDists = new Set<string>();
  const liveInstalledNodePkgs = new Set<string>();
  const markerLines = new Set<string>();

  for (const rawLine of probe.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('PYVER:')) {
      pyVer = line.slice(6).trim() || 'unknown';
    } else if (line.startsWith('DIST:')) {
      liveInstalledDists.add(normalizeDistName(line.slice(5)));
    } else if (line.startsWith('NPKG:')) {
      liveInstalledNodePkgs.add(line.slice(5).trim());
    } else {
      markerLines.add(line.toLowerCase());
    }
  }

  const pendingPython: string[] = [];
  for (const pkg of scan.pythonPackages) {
    const baseName = extractPythonPackageBaseName(pkg);
    const norm = normalizeDistName(baseName);
    const taggedKey = pyVer !== 'unknown' ? `${pyVer}:${pkg.toLowerCase()}` : pkg.toLowerCase();
    const isPresentLive = liveInstalledDists.size > 0 && liveInstalledDists.has(norm);
    const isPresentInMarker =
      markerLines.has(taggedKey) &&
      (liveInstalledDists.size === 0 || liveInstalledDists.has(norm));
    if (isPresentLive || isPresentInMarker) {
      result.skippedPackages.push(pkg);
    } else {
      pendingPython.push(pkg);
    }
  }

  const pendingNode: string[] = [];
  for (const pkg of scan.nodePackages) {
    const baseName = extractNodePackageBaseName(pkg);
    if (liveInstalledNodePkgs.has(baseName)) {
      result.skippedPackages.push(pkg);
    } else {
      pendingNode.push(pkg);
    }
  }

  if (pendingPython.length === 0 && pendingNode.length === 0) return result;

  const newlyInstalledMarkerTags: string[] = [];

  for (const batch of chunkPackageList(pendingPython, 20)) {
    let batchOk = false;
    try {
      const res = await installWorkspacePackages(workspaceId, 'pip', batch);
      const output = `${res.stdout}\n${res.stderr}`.trim();
      if (output) result.outputs.push(output.slice(-4000));
      if (res.exit_code === 0) {
        result.installedPackages.push(...batch);
        newlyInstalledMarkerTags.push(
          ...batch.map((pkg) => (pyVer !== 'unknown' ? `${pyVer}:${pkg.toLowerCase()}` : pkg.toLowerCase())),
        );
        batchOk = true;
      }
    } catch {
      batchOk = false;
    }
    if (batchOk) continue;

    try {
      const uvRes = await installWorkspacePackages(workspaceId, 'uv', batch);
      const uvOutput = `${uvRes.stdout}\n${uvRes.stderr}`.trim();
      if (uvOutput) result.outputs.push(uvOutput.slice(-4000));
      if (uvRes.exit_code === 0) {
        result.installedPackages.push(...batch);
        newlyInstalledMarkerTags.push(
          ...batch.map((pkg) => (pyVer !== 'unknown' ? `${pyVer}:${pkg.toLowerCase()}` : pkg.toLowerCase())),
        );
        continue;
      }
    } catch {
    }

    for (const pkg of batch) {
      let installed = false;
      const pkgErrors: string[] = [];
      for (const manager of ['pip', 'uv'] as const) {
        try {
          const single = await installWorkspacePackages(workspaceId, manager, [pkg]);
          const singleOut = `${single.stdout}\n${single.stderr}`.trim();
          if (singleOut) pkgErrors.push(`[${manager}:${pkg}] ${singleOut.slice(-1000)}`);
          if (single.exit_code === 0) {
            installed = true;
            break;
          }
        } catch (err) {
          pkgErrors.push(
            `[${manager}:${pkg}] ${err instanceof Error ? err.message : 'install failed'}`,
          );
        }
      }
      if (installed) {
        result.installedPackages.push(pkg);
        newlyInstalledMarkerTags.push(
          pyVer !== 'unknown' ? `${pyVer}:${pkg.toLowerCase()}` : pkg.toLowerCase(),
        );
      } else {
        result.failedPackages.push(pkg);
        if (pkgErrors.length > 0) {
          result.outputs.push(pkgErrors.join('\n').slice(-4000));
        }
      }
    }
  }

  for (const batch of chunkPackageList(pendingNode, 20)) {
    let batchOk = false;
    try {
      const res = await installWorkspacePackages(workspaceId, 'npm', batch);
      const output = `${res.stdout}\n${res.stderr}`.trim();
      if (output) result.outputs.push(output.slice(-4000));
      if (res.exit_code === 0) {
        result.installedPackages.push(...batch);
        batchOk = true;
      }
    } catch {
      batchOk = false;
    }
    if (batchOk) continue;

    for (const pkg of batch) {
      let installed = false;
      const pkgErrors: string[] = [];
      try {
        const single = await installWorkspacePackages(workspaceId, 'npm', [pkg]);
        const singleOut = `${single.stdout}\n${single.stderr}`.trim();
        if (singleOut) pkgErrors.push(`[npm:${pkg}] ${singleOut.slice(-1000)}`);
        if (single.exit_code === 0) {
          installed = true;
        }
      } catch (err) {
        pkgErrors.push(`[npm:${pkg}] ${err instanceof Error ? err.message : 'install failed'}`);
      }
      if (installed) {
        result.installedPackages.push(pkg);
      } else {
        result.failedPackages.push(pkg);
        if (pkgErrors.length > 0) {
          result.outputs.push(pkgErrors.join('\n').slice(-4000));
        }
      }
    }
  }

  if (newlyInstalledMarkerTags.length > 0) {
    const record = Array.from(new Set([...markerLines, ...newlyInstalledMarkerTags])).sort();
    const bytes = new TextEncoder().encode(record.join('\n') + '\n');
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1) {
      binary += String.fromCharCode(bytes[i]!);
    }
    const b64 = btoa(binary);
    await runWorkspaceCommandRemote(
      workspaceId,
      `printf '%s' ${shellQuote(b64)} | base64 -d > ${shellQuote(PACKAGE_MARKER_FILE)}`,
    ).catch(() => undefined);
  }

  return result;
}

export function isMainPythonFile(name: string): boolean {
  return name.replace(/^\/+/, '') === 'main.py';
}
